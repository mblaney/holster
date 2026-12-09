import {subtle} from "./sea-utils.ts"

// A blob is split into pieces of this many bytes, apart from its last piece.
export const PIECE_SIZE = 262144
// The length of a SHA-256 hash, which is each piece's entry in a piece list.
const HASH_SIZE = 32

export type Bytes = Uint8Array | Blob

export interface BlobHash {
  root: string
  list: Uint8Array
  size: number
}

const digest = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await subtle.digest("SHA-256", bytes as BufferSource))

// Roots are unpadded base64url, so they're safe in file names and addresses.
const base64url = (bytes: Uint8Array): string => {
  let text = ""
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

const byteLength = (bytes: Bytes): number =>
  bytes instanceof Uint8Array ? bytes.length : bytes.size

// Returns piece index of bytes, which is a Uint8Array or a Blob. Only that
// piece of a Blob is read.
export const piece = async (
  bytes: Bytes,
  index: number,
): Promise<Uint8Array> => {
  const start = index * PIECE_SIZE
  const end = Math.min(start + PIECE_SIZE, byteLength(bytes))
  if (bytes instanceof Uint8Array) return bytes.subarray(start, end)

  return new Uint8Array(await bytes.slice(start, end).arrayBuffer())
}

// Returns how many pieces a blob of this size has.
export const pieceCount = (size: number): number => Math.ceil(size / PIECE_SIZE)

// Returns how many pieces a piece list has.
export const listCount = (list: Uint8Array): number => list.length / HASH_SIZE

// Returns how many bytes the piece list of a blob of this size has.
export const listSize = (size: number): number => pieceCount(size) * HASH_SIZE

// Returns whether a piece is present in a bitmap of the pieces present, which
// has one bit for each piece.
export const hasPiece = (bitmap: Uint8Array, index: number): boolean =>
  ((bitmap[index >> 3]! >> (index & 7)) & 1) === 1

// Returns the first and last pieces a byte range covers, where end isn't
// included. An empty range gives a last piece before its first.
export const pieceRange = (start: number, end: number): [number, number] => [
  Math.floor(start / PIECE_SIZE),
  Math.floor((end - 1) / PIECE_SIZE),
]

// Works out a blob's root, piece list and size from its bytes, a Uint8Array
// or a Blob, reading one piece at a time.
export const hash = async (bytes: Bytes): Promise<BlobHash> => {
  const size = byteLength(bytes)
  const count = pieceCount(size)
  const list = new Uint8Array(count * HASH_SIZE)
  for (let i = 0; i < count; i++) {
    list.set(await digest(await piece(bytes, i)), i * HASH_SIZE)
  }
  return {root: base64url(await digest(list)), list, size}
}

// Returns whether a piece list belongs to root.
export const verifyList = async (
  root: string,
  list: Uint8Array,
): Promise<boolean> =>
  list.length % HASH_SIZE === 0 && base64url(await digest(list)) === root

// Returns whether bytes are piece index of the blob with this piece list.
export const verifyPiece = async (
  list: Uint8Array,
  index: number,
  bytes: Uint8Array,
): Promise<boolean> => {
  const expected = list.subarray(index * HASH_SIZE, (index + 1) * HASH_SIZE)
  if (expected.length !== HASH_SIZE) return false

  const actual = await digest(bytes)
  return actual.every((byte, i) => byte === expected[i])
}
