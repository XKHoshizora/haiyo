/**
 * The memory allowance for attachments in one call (four images of 5 MiB, or two PDFs of
 * 10 MiB). A request carrying audio must also fit this many bytes after encoding. Keep the
 * same ceiling at admission, before the blob is read, and at the gateway, where the SDK's
 * whole request including the tools and any earlier rounds can finally be measured.
 */
export const CALL_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
