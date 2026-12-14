# Blobs

How holster stores, refers to and transfers large immutable data, as of
version 3.3.0, and why it works the way it does.

## Why

Holster's graph is stored by radisk, which is built for small values that
change, found quickly by soul and key. Large files such as audio, video and
images don't change once written, are read in ranges rather than by key, and
gain nothing from radisk's radix tree or its file splitting. Today apps store
them as base64 chunk nodes, which costs a third more on disk, on the wire and
in memory, fills the graph and radisk's cache with media, and needs decoding
before use.

Blobs give holster a second kind of storage for immutable bytes, addressed by
their content, beside the graph rather than inside it. The graph refers to a
blob with an ordinary rel, and blobs travel over holster's own websocket, so
every relay stores and serves them the same way it does graph data.

## Goals

- Store large immutable data once, as raw bytes, outside radisk.
- Refer to it from the graph with an ordinary rel.
- Transfer it over holster's websocket, checking every piece as it arrives,
  so it can stream and resume.
- Read any byte range without loading the whole blob into memory.
- Keep a blob exactly as long as something refers to it.
- Keep holster's core free of HTTP, while making blobs easy to serve over it.

## Not goals

- Changing how the graph or radisk store data.
- Mutable blobs. A changed file is a new blob, and the graph refers to it.
- Built-in encryption. An encrypted blob is ciphertext an app made, hashed
  like any other bytes.

## Terms

- **Blob:** an immutable sequence of bytes.
- **Piece:** a fixed 256KiB (262,144 byte) section of a blob. The last piece
  is shorter, unless the size is a multiple of the piece size.
- **Piece list:** the SHA-256 hash of each piece, 32 bytes each, joined in
  order.
- **Root:** the SHA-256 hash of the piece list, written as unpadded
  base64url (43 characters). It's the blob's id. An empty blob has an empty
  piece list.

A 300MB file has 1,145 pieces and a 36KiB piece list. Any piece can be checked
against the piece list, and the piece list against the root, so a peer never
needs to be trusted for the bytes it sends.

## In the graph

### A rel to a content addressed soul

A blob is referred to with an ordinary rel, to a soul made from its root:

```js
{"#": "&<root>"}
```

The `&` prefix marks a soul whose content is fixed by its name, as `~` marks a
user's soul. Radisk already stores rels, and SEA and HAM already handle them,
so nothing about how values are stored, signed or merged changes.

### The blob's node

The node at `&<root>` is the blob's own:

```js
{
  size: 314572800
}
```

- It only holds facts about the bytes, which are the same on every peer and
  never change, so it needs no state or signature, and a peer can check it,
  since the piece list must hash to the root and the size must fit the number
  of pieces in it.
- It isn't stored in radisk. A peer answers a get for it from the blob store,
  and never accepts a put to an `&` soul.
- How much of a blob is stored on a device varies by peer and over time, so
  it isn't part of the node (see [Progress](#progress)).
- Everything else about the file, such as its mime type or image size, is the
  app's own data, kept beside the rel.

Every blob uses the same 256KiB pieces, so a root always means the same thing,
the same bytes always have the same root, and a range maps to pieces without
asking anything first. A piece list has 32 bytes for each piece, so it's
512KiB for a 4GiB blob, and is sent in one message.

A root doesn't say which piece size or hash made it, so an `&` soul always
means SHA-256 over 256KiB pieces. A different format would use a different
prefix, so it could be added beside this one.

For example, an app storing an image might put `{mimeType, width, height,
blob}`, with `blob` a rel to the image's bytes. The same file put twice, or by
two accounts, has the same root, so it's stored once.

## Reading

### The query

Since the reference is a rel, the chain resolves it like any other:

```js
const chain = holster.get("media").next(id)

// The blob's node, {size}, or null if no peer has it.
const blob = await chain.next("blob")
chain.next("blob", blob => {})

// All of its bytes, or a range of them, as a Uint8Array, or null if the
// pieces couldn't be fetched from any relay.
const bytes = await chain.next("blob").read()
const range = await chain.next("blob").read(start, end)
chain.next("blob").read(bytes => {})
chain.next("blob").read(start, end, bytes => {})
```

Both work with a callback or with `await`, like a get, with the callback
always last so the range can be left out.

When a node is read, any rels to `&` souls in it are left as rels rather than
resolved into `{size}`, unlike other rels, so data that's read and put
somewhere else still refers to the blob (see [Copies](#copies)). The chain
resolves one when it's followed explicitly, as above.

`read` is a new chain method, which only applies where the chain ends at an
`&` soul. Its range defaults to the whole blob, `start` of 0 and `end` of the
node's `size`. The range it returns is held in memory, so a large blob is read
in ranges rather than all at once. Media elements read through the service
worker (see [HTTP](#http)), which asks for ranges as they play, so `read` is
all an app needs. A method returning a stream could be added if an app ever
reads a whole large blob in its own code.

### Read is the pull

A get for `&<root>` is an ordinary get, with no side effects. A peer answers it
from its blob store.

`read` is what fetches bytes. It asks for the piece list if it doesn't have
it, then for just the pieces its range covers that aren't held locally, writes
them to the local blob store as they're checked, and returns the range. A peer
answers each request with what was asked for, or that it doesn't have it.

Unlike other messages, which a client sends to all its relays, these requests
go to one relay at a time, so nothing is downloaded once for each relay (see
[Routing](#routing)). If that relay doesn't have what was asked for, or
doesn't answer within 10 seconds, `read` asks the next. Everything is checked
against its hash, so it doesn't matter which relay sends it. Two reads that
need the same piece share one request.

### Progress

```js
const blob = holster.get("media").next(id).next("blob")

// How much is stored on this device now, from 0 to 100.
const percent = await blob.progress()

// Called now, and again each time a piece is stored, until it's stopped.
const show = percent => {}
blob.progress(show)
blob.off(show)
```

`progress` reports how much of the blob is stored on this device, as a whole
number from 0 to 100, which is only 100 once every byte is there. Awaited, it
gives the current value once. With a callback, it keeps calling back as pieces
are stored, like `on`, until `off` stops it, since it's only useful if it
updates.

It never fetches anything. Something else always does: `read`, or the service
worker answering a media element. So a list can show each blob's progress
without downloading every one, and an app that wants to load a blob and show
its progress calls `read` and `progress` together.

It describes one device at one moment, so it isn't graph data and doesn't
sync. Anything with a meaning to the app, such as a server failing to download
a file, stays in the app's own data.

### How ranges map to storage

Radisk isn't involved. Every piece but the last is the same size, so a byte
range is arithmetic:

- The range from `start` to `end` covers pieces `floor(start / 256KiB)` to
  `floor((end - 1) / 256KiB)`.
- In Node, a blob is one contiguous file, so the range is read from the file
  at its offset, without reading the rest.
- In the browser, each piece is stored on its own (see [Browser](#browser)),
  so the pieces the range covers are read and the first and last are trimmed.

## Writing

```js
// bytes is a Uint8Array or a Blob.
await holster.get("media").next(id).put({mimeType: "audio/mpeg", blob: bytes})
```

`put` recognises bytes itself. It hashes them, stores them in the local blob
store, and puts a rel to `&<root>` in their place, so the rel is what's stored
and synced, and radisk, SEA and HAM see nothing new.

The root isn't known until every piece is hashed, so a `Blob` is read twice, a
piece at a time: once to hash each piece, which gives the piece list and the
root, and again to write each piece to the blob store. A large file is never
held in memory, as long as its `Blob` is backed by disk:

- **In the browser,** a file the user picks is already a `Blob` backed by
  disk.
- **In Node,** `fs.openAsBlob(path)` gives a `Blob` backed by a file, such as
  an episode a server has downloaded.

A stream can't be read twice, so streams aren't accepted. Accepting them would
need the bytes written to a temporary file while they're hashed, which can be
added if an app ever needs to store a download without saving it first.

Until radisk writes the rel, the stored blob has no references, so it starts
on the removal queue and comes off it once the rel is written (see
[Removing](#removing)).

A relay doesn't acknowledge the put until it has the blob (see
[Getting blobs onto a relay](#getting-blobs-onto-a-relay)). In the browser, the
souls a put that refers to a blob writes stay on the offline list until it's
acknowledged, so if the connection drops, or the app restarts, partway through
an upload, it's sent again.

## Storage

### Node

Blobs go in a directory beside radisk's, `<file>-blobs`, so `radata-blobs` by
default. Every name comes from the blob's root, with two levels of folders
from its first four characters, so each folder stays small even with millions
of blobs:

```
radata-blobs/ab/cd/abcd…       the blob's bytes
radata-blobs/ab/cd/abcd….json  its size, piece list, pieces present and counts
radata-blobs/queue             the removal queue
```

#### The data file

All of a blob's pieces are stored together in one file, each at its own
offset, `index * 256KiB`:

- When a blob is started, its file is created at the piece list's length
  times 256KiB, since only the list is known then, and cut to the exact size
  when the last piece is written.
- Each piece is written at its offset, in whatever order pieces arrive, so a
  partial blob is a file with gaps. The parts not written yet read as zeros,
  and the `.json` file records which pieces are really there.
- A range is read from its offset without reading the rest of the file.

#### The `.json` file

```json
{
  "size": 314572800,
  "list": "<the piece list, base64url>",
  "have": "<a bitmap of the pieces present, base64url>",
  "refs": {"<owner's public key>": 2, "": 1}
}
```

- **`size`:** the exact size, which is what the blob's node returns. A local
  `put` knows it once the bytes are hashed, and a download once its last piece
  arrives.
- **`list`:** the piece hashes, 32 bytes each, about 48KiB for a 300MB file.
- **`have`:** one bit per piece. It's dropped once every piece is present,
  which is how a complete blob is recorded.
- **`refs`:** reference counts by owner, with `""` for unsigned data. Their
  total is the blob's count, and each owner's is what storage limits use.

A blob that's referred to but hasn't been fetched only has `refs`.

While a blob's pieces arrive, `have` is kept in memory and saved at most once
a second, and again once the blob is complete, rather than rewriting the file
for every piece. A crash in between only means fetching again the few pieces
that were written but not recorded. Reference counts are saved as soon as they
change, since a lost count is what could lose data.

#### Writing safely

The `.json` file and the queue are written to `<name>.<random>.tmp` in the
same folder, then renamed, so a crash never leaves either half written. Unlike
radisk, which writes its temporary files to the current directory, these stay
in the same folder, so the rename can't fail by crossing filesystems.

### Browser

In the browser, each piece is stored as its own file, in the Origin Private
File System, under `<file>-blobs`:

```
<file>-blobs/ab/cd/abcd…/0       the blob's first piece
<file>-blobs/ab/cd/abcd…/1       its second piece, and so on
<file>-blobs/ab/cd/abcd….json    as in Node
<file>-blobs/queue               the removal queue
```

Browsers can't write into the middle of a file cheaply. Writing part of an
existing file with `createWritable` copies the whole file first, so storing a
blob one piece at a time in a single file costs more with every piece. Measured
in Chrome, a 256KiB piece took 14ms to write into an 8MB file, 73ms into a 64MB
file and 276ms into a 256MB file, about 6 minutes for a 300MB episode. A piece
written as its own file took 2.5ms whatever the blob's size, and reading a 1MB
range across four piece files took 5ms. Sync access handles write in place
quickly, but only in a worker, which holster would have to start in every app.

A piece file is complete once it's written, so the `have` bitmap is only
needed in the `.json` file to know which pieces are present without listing
the folder. Writes go through `createWritable`, which replaces a file in one
step when it's closed, so the `.json` file and the queue never need a
temporary file. The Origin Private File System is available to service
workers, which serve ranges to media elements (see [HTTP](#http)).

Where `createWritable` isn't available, as in older Safari, an IndexedDB object
store keeps the same entries, keyed `<root>:<index>` for pieces, `<root>:json`
and `queue`.

### Store interface

The store gains a blob interface beside its graph one:

```js
store.blob.start(root, list) // a blob whose piece list has been checked
store.blob.write(root, index, bytes) // one checked piece
store.blob.has(root) // {size, pieces: bitmap}, or null without a piece list
store.blob.list(root) // the piece list, or null without one
store.blob.read(root, start, end) // bytes, where present
store.blob.ref(root, owner, change) // {total, owned}, the new counts
store.blob.remove(root)
store.blob.queue(entries) // read the removal queue, or save it
```

- `start` creates a blob once its piece list has been checked against its
  root, whether it was hashed from a local `put` or fetched from a peer, so its
  pieces can then be written.
- `ref` works whether or not a blob's bytes are present, since a browser
  counts a rel before it fetches anything. It returns the blob's new total,
  so holster knows when to add the blob to the removal queue, and the owner's
  own count, so a relay knows when the blob starts or stops counting towards
  the owner's storage.
- Holster wraps the blob store with its reference counting, so `store.blob`
  is the one interface wire uses. Its `start` puts a blob that nothing refers
  to yet on the removal queue (see [Removing](#removing)).
- `store.trimCache` drops blobs' metadata from memory along with radisk's
  files, the same way, when memory runs low or it's been idle. Metadata for a
  blob that isn't here is never kept, so asking about blobs that don't exist
  doesn't fill memory.

#### Backends

The blob store keeps each blob's metadata, counts and pieces present itself,
and a backend only reads and writes what it's given. There's one for Node,
one for the Origin Private File System, one for IndexedDB, and one in memory:

```js
backend.readMeta(root) // a blob's .json, or null
backend.writeMeta(root, json)
backend.removeMeta(root)
backend.create(root, length) // a blob's data, before its pieces are written
backend.writePiece(root, index, bytes)
backend.finish(root, size) // once the last piece gives the exact size
backend.readRange(root, start, end)
backend.removeData(root)
backend.readQueue() // the removal queue, or null
backend.writeQueue(json)
```

A custom `store` option keeps blobs with the backend it gives as `blob`, for
example one for an object store such as S3, or in memory without one, so a
custom store decides where everything is kept.

## Reference counts

Every peer counts the references its stored data makes to each blob, as they
change, so nothing has to be scanned. What a peer does with the count is up to
it: by default it removes a blob once nothing refers to it, but a relay can be
set to keep blobs whatever their count.

### Where they're counted

Radisk is the one place that sees both the old and the new value whenever a
property is stored, when `save.put` writes the key into its file's tree. So
radisk counts them there:

- A stored value that becomes a rel to `&<root>` adds a reference to that blob.
- A stored value that was a rel to `&<root>`, and becomes anything else,
  removes one.

HAM has already decided which value wins before radisk writes, so concurrent
writes can't count twice.

Only rels radisk has in hand are counted. A rel inside an encrypted value
isn't seen, and isn't counted, since radisk and SEA don't overlap.

Each count is kept for the owner of the rel, the account that owns the node
it's stored in, or no one for unsigned data. Radisk finds the owner from the
node's public key property, which is stored in the same file as the rest of
the node. The per owner counts are what storage limits use (see
[Relay rules](#relay-rules)).

### Removing

When a blob's last reference goes, it's added to a removal queue with the time
it got there. If a new reference arrives before its grace period ends, an hour
say, it comes off the queue. Otherwise it's removed once the grace period is
over. The queue is saved with the blob store (see [Storage](#storage)), so it
survives a restart.

A blob stored by a `put` has no references until radisk writes the rel to it,
so it starts on the queue too, and comes off it then. A relay set to keep blobs
skips the queue.

### Repairs

A crash between radisk's write and the count's could leave a count wrong. A
tool that recounts every blob from radisk's files can be added if that ever
happens.

### Browsers

Browsers run the same radisk, so they count references the same way. A
browser only ever reads a blob through a rel in graph data it has read, which
it stores in IndexedDB, so every blob it holds has a reference. When that data
changes, such as an item being removed, the count goes and so does the blob.

### Copies

Any copy of a node that includes a blob rel is another reference, as long as
the copy keeps the rel as a rel:

- **Copied through holster:** data read with a get and written with a put keeps
  its blob rels, since reads leave them unresolved. The copy's rels are counted
  when radisk writes them, so the blob is kept while either copy exists. This
  covers holster-browser's `UpdatePassword`, which copies an account's nodes to
  its new keys.
- **Copied into an encrypted or serialized value:** a rel inside isn't visible
  to radisk, so it isn't counted. Code that makes such a copy has to find the
  blob rels in what it's copying, and store each one as a plain value beside
  the encrypted or serialized one.

Bookmarks are the second kind. A bookmark's item stays encrypted, with each of
its blob rels stored as a plain value beside it, so every relay keeps the blob
while the bookmark exists, even after the item it came from is gone, and every
device gets it. A relay can see which blobs a user has bookmarked. That's
accepted, in exchange for not keeping encrypted copies of the bytes.

## Wire protocol

The format of graph messages is unchanged, including gets for `&` souls,
though relays handle puts that refer to blobs differently (see
[Getting blobs onto a relay](#getting-blobs-onto-a-relay)). Piece transfers
are new, and their bytes travel in binary websocket frames.

### Binary frames

```
[4 bytes: length of the JSON, big endian][JSON][bytes]
```

The JSON is an ordinary holster message, with `#` and `@` for tracking.
Messages without bytes stay text frames. Frames are sent as an `ArrayBuffer`,
which every websocket implementation passes through unchanged.

### Routing

Graph messages go to every relay a client has, and a relay passes on what
isn't for itself. Blob messages don't: each one goes to exactly one
connection, and is answered where it arrives. A reader asks one relay at a
time, a relay asks the connection whose put it's holding, and a reply goes
back to whoever asked.

A relay that doesn't have what's asked for finds it, see
[Passing blobs on](#passing-blobs-on). That's the only time a relay asks on
anyone else's behalf, and it does it with requests of its own, so a reply
still goes back to the connection that asked.

### Passing blobs on

A relay doesn't store a blob that's over `maxBlobSize` or would take an owner
over their limit (see [Relay rules](#relay-rules)), and the put that refers to
it is applied anyway. Readers still need the bytes, so a relay asked for a
blob it doesn't have gets it from a connection that does:

- **Finding it:** the relay asks each of its other open connections for the
  piece list. The first list that's checked against the root wins, and the
  relay remembers that connection for the blob for five minutes after it was
  last used, or until it closes. Requests for the same blob while it's being
  found share the search.
- **The size:** a peer sends a blob's size with its piece list when it knows
  it, so a relay can answer a get for the blob's node, `&<root>`, without
  storing it. A relay answers those gets itself, rather than passing them on
  as it does other gets, since a peer without the blob would answer null.
- **Pieces:** a request for a piece the relay doesn't have is asked of that
  connection, and the piece is checked against the list before it's passed
  on, so the device holding the file can't send anything else. Nothing is
  stored on the way through.
- **Limits:** passing a piece on uses one of the eight answers the relay gives
  the reader's connection at once, and one of the four requests it keeps in
  flight to the holder's connection, so pass-through is bounded the same way
  as everything else.

If no connection has the blob, the reader gets `null`, as it would from a
relay that doesn't have it. When the device that has the file comes back, the
next read finds it.

They also skip a client's send queue and its send rate, which are there to
keep graph messages from overloading a relay. The requester sets the pace
instead:

- A peer keeps at most four requests in flight on each connection, shared by
  everything asking on it, every `read` and a relay's fetches for held puts.
  However many reads are waiting, the peer at the other end never sees more
  than four at once, and the rest wait on the requester's side.
- Waiting requests take turns by who asked, each read sending its next one in
  turn, so a short read isn't held up behind a long one.
- A peer replying `busy` has what was asked for but not the time, so it's
  asked again after 100ms, doubling up to a second, within the request's 10
  seconds. Holster peers never get it from each other, since four is under
  the eight a peer answers at once.

### Asking for pieces

```js
{"#": id, "blob": {"#": root, "list": true}} // the piece list
{"#": id, "blob": {"#": root, "piece": index}} // one piece
```

A request is for one piece, so a reply is at most 256KiB plus its JSON. A
reader that needs several pieces sends several requests, a few at a time.

`maxMessageSize` limits graph messages, which are parsed as JSON in one go.
A binary frame is limited instead to the larger of a piece and the piece list
of a blob of `maxBlobSize`, with room for its JSON, so the two settings can
be changed independently.

### Replies

```js
// Binary frames: the JSON, then the piece list or the piece's bytes.
{"#": id2, "@": id, "blob": {"#": root, "list": true}}
{"#": id2, "@": id, "blob": {"#": root, "piece": index}}

// Text frames, when the peer doesn't have what was asked for, or already has
// as many requests from this connection as it answers at once.
{"#": id2, "@": id, "blob": {"#": root}, "err": "not found"}
{"#": id2, "@": id, "blob": {"#": root}, "err": "busy"}
```

Every peer answers these from its blob store, browsers included, since a
relay fetches a blob from the writer that put it.

### Checking

A reader checks the piece list against the root first, then each piece against
the piece list, and drops anything that doesn't match. A peer sending bad data
can only waste bandwidth, never corrupt a blob.

### Getting blobs onto a relay

A relay can't check a blob it doesn't have, so a reference to one doesn't
enter its graph until the blob is complete and checked. Peers only ever ask
for pieces, they never push them:

1. A writer stores the blob locally and puts a rel to it.
2. A relay that receives a put with a rel to an `&` soul it doesn't have
   complete holds the put back, without mixing, storing or broadcasting it.
   With `secure` set, it checks the put's signatures first, so an unsigned put
   can't make it download anything.
3. It asks the connection the put came from for the piece list, and checks it
   against the root. The list's length gives the blob's size to within a
   piece, so a blob over `maxBlobSize`, or one that would take its owner over
   their limit, isn't fetched. The put is applied without it, and the blob is
   passed on when it's read (see [Passing blobs on](#passing-blobs-on)).
4. It asks for each piece it doesn't have, four at a time, checks it and
   writes it to the blob store. Another put referring to the same blob while
   it's being fetched waits for the same fetch.
5. Once the blob is complete, it applies the put as normal, storing,
   broadcasting and acknowledging it.

If the upload fails, the put fails, and nothing enters the graph. A writer
keeps a put that refers to a blob until a relay acknowledges it, rather than
only until it's sent, since a relay can take minutes to fetch the blob. If
the connection drops first, the writer sends the put again when it reconnects,
and the relay only asks for the pieces it's still missing, since the rest are
already in its blob store. Sending a signed put again is harmless, since HAM
ignores repeats, and a relay acknowledges a put it already has, so the writer
knows it arrived. A client sends a put to every relay it has, and the first
acknowledgement is enough, as it is for any other put.

Since a relay's graph only refers to blobs it has complete, or doesn't store
and passes on, readers never meet a blob that's still arriving. A relay
fetches a blob from the connection whose
put referred to it. Fetching from other relays and peers would use the same
requests.

## Relay rules

- **Uploads:** a relay only fetches blobs that a put it has received refers
  to, and only applies the put once the blob is complete, or once it's
  decided not to store it. With `secure` set, that's a signed put, so a blob
  always belongs to an account.
- **Storage limits:** limits only decide what a relay stores, never what
  clients can do. With `userLimit` set, a blob's size counts once against
  each owner of a rel to it, however many rels that owner has. The piece list
  gives the size before any pieces are sent, so a blob that would take its
  owner over their limit isn't fetched, but the put is applied and the blob
  is passed on when it's read. A blob the relay already has is never refused.
  The size is added to the owner's usage when their count for the blob goes
  from 0 to 1, or once the blob is stored if they referred to it first, and
  taken off when the count goes back to 0.
- **Keeping:** a relay removes blobs nothing refers to, unless it's set to keep
  them all.
- **Size:** `maxBlobSize` caps the size a relay stores, 4GiB by default,
  which covers any audio or video an app is likely to store, and keeps a
  piece list to 512KiB. A larger blob is passed on rather than stored, the
  same as one over a limit. A relay that needs to store larger blobs can
  raise it.
- **Requests:** a relay answers requests for any root it has. A root comes
  from the graph or from the file itself, so anyone with a copy of a file can
  tell whether a relay has it, by asking or by how quickly an upload of it is
  acknowledged. A relay passes on requests for roots it doesn't have, so the
  same goes for the devices connected to it. An app storing private files
  encrypts them before putting them, so the same file under different keys
  has different roots.
- **Rate limits:** blob messages don't count towards a connection's message
  rate limit, since an upload alone can be thousands of pieces. Instead a peer
  answers up to 8 requests from a connection at once, and replies `busy` to
  any more.

## HTTP

Holster's core never speaks HTTP. Blobs are made to be served over it though,
since a root never changes and identifies its content exactly:

- **Service worker, in the browser:** holster-browser's `serveMedia` answers
  range requests for `/media/<root>` in an app's service worker. It asks the
  page for each range, and the page reads it with
  `holster.get("&<root>").read(start, end)`, which uses whichever store the
  page has, the Origin Private File System or IndexedDB, and fetches any
  missing pieces over the websocket. Media elements can then stream, seek and
  work offline. Outside holster, apps call the root a ref.
- **Companion package, on a relay:** if one's needed, a read only HTTP
  handler that serves `/blob/<root>` ranges from the blob store, with the root
  as its `ETag` and `Cache-Control: immutable`, so browsers, proxies and CDNs
  can cache it. Nothing above needs it.

## Compatibility

Deployments may run any mix of versions, so blobs have to work alongside peers
that don't support them. Radisk's format doesn't change, since references are
ordinary rels, and the blob store is a new folder older versions ignore.

| Combination                 | What happens                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Old client, new relay       | Graph data is unchanged, so the client works as before. It can resolve a blob rel to `{size}` but can't read the bytes, which only apps using blobs do. |
| New client, old relay       | The relay stores the rel as ordinary data without fetching the blob. Apps deploy their clients and relays together, so this isn't expected to last.     |
| Old and new relays together | A new relay rejects a put referring to a blob when the connection it came from can't supply the blob, so its graph only refers to blobs it has.         |
| Binary frames               | Only sent in reply to piece requests, which only new peers make, so older peers never receive them.                                                     |
| Downgrading                 | Rels are left pointing at nodes an older version can't answer, and nothing else changes.                                                                |

The one change in behaviour is that from 3.3.0, puts to souls starting with
`&` are rejected.

`fs.openAsBlob`, which gives a large file as a `Blob` in Node, needs Node 19.8
or later. On older versions, put a `Uint8Array`.

Existing base64 chunk nodes are ordinary graph data and keep working. An app's
own data format is the app's to manage: an old copy of an app that's cached in
a browser won't know to read a blob rel where it expects chunks, so an app may
need to write both formats for a while.

## Tests

Each test has a TypeScript copy under `ts/test/`.

- `test/blob.test.js`: hashing, the piece list and the piece helpers.
- `test/frame.test.js`: the binary frame format.
- `test/blobstore.test.js`: the blob store with each backend that runs in
  Node, partial blobs, pieces written at the same time, and metadata kept in
  memory.
- `test/blobs.test.js`: the removal queue, counting in radisk, `put`, `read`
  and `progress`, answering and asking for pieces, relays that misbehave,
  relays holding puts, and storage limits.
- `test/system/blobs.test.js`: a blob's whole lifecycle, a restart, and a
  user's blob through a relay.
- `test/wire.offline.test.js`: sending blob puts again until a relay
  acknowledges them.

The `blob-1mb`, `blob-30mb` and `blob-300mb` benchmark scenarios write and
read back a file of each size, measuring throughput, disk space and peak
memory, see [bench/README.md](bench/README.md).
