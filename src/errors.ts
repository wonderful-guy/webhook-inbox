export type SignatureErrorCode =
  | 'missing_header'
  | 'malformed_header'
  | 'timestamp_out_of_range'
  | 'no_matching_signature'
  | 'unknown_key'
  | 'unsupported_algorithm'
  | 'body_hash_mismatch'
  | 'invalid_payload';

/** Thrown when a webhook cannot be authenticated. Always answer these with 400. */
export class SignatureError extends Error {
  readonly code: SignatureErrorCode;

  constructor(code: SignatureErrorCode, message: string) {
    super(message);
    this.name = 'SignatureError';
    this.code = code;
  }
}
