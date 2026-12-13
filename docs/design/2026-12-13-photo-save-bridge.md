# Save a picture to Photos · iOS bridge · 2026-12-13

Add `"photo.save"` to the **`calls` array of the `hello` reply** when the shell implements this call, even if permission has been denied. The page checks the latest valid answer, independently of `photo.pick`. Without the offer the page keeps its download links, including the older shell's share sheet. A download gives no evidence of a save.

## One tap, one address

The page gives the shell the very address the viewer uses for 保存图片 or 下载原图. Only three fields go in `args` through `window.webkit.messageHandlers.haiyo.postMessage`. WebKit correlates the promise and reply.

```ts
{
  name: "photo.save",
  args: {
    url: string,   // absolute HTTPS address on the app's own origin
    name: string,  // suggested file name only
    type: "image/jpeg" | "image/png" | "image/webp" | "image/gif"
  }
}
```

A picture of any size takes the same small request. The page neither downloads the file for the save nor reads its bytes. For a picture in a reply, a person's picture or one picture of an album, use that attachment's `mime`. For the original use its own `type`. A file name can be misleading. Only when a message predates the stored type, the page asks for the headers with a same-origin `HEAD` on the checked address, refusing redirects. The existing route returns the type without opening the file. Keep the previous 30-second wait for this metadata lookup alone. A missing or invalid type fails before the bridge call.

## Which addresses the shell may fetch

The page accepts the exact root-relative link or its absolute spelling on the page's own HTTPS origin. It sends the absolute spelling. The shell must **independently** check the calling main frame and its origin as for the other bridge calls, then the address against the app's configured HTTPS origin (scheme, host and effective port). Refuse before looking up cookies or making any request unless the address is exactly that origin followed by one of these paths from `app/web/src/api/routes.js`.

| Path | File |
| --- | --- |
| `/api/attachments/<uuid>` | The picture shown in the conversation |
| `/api/pictures/<uuid>/original` | Its original, when kept |

The id is one UUID in hexadecimal groups of 8-4-4-4-12. Compare the raw string with the address reconstructed from the trusted origin and the matched path. This excludes credentials, escaped characters, dot segments, backslashes, queries, fragments and extra segments, including the service's optional file name. **Do not follow redirects**, even on this site. Both routes serve the file directly. A check made only after following a redirect would already have allowed another request.

Check the name and type on both sides. The name is nonblank, 1–255 UTF-16 units, with no leading dot, slash, backslash, U+0000–001F or U+007F. Accept only the four types above. Never log addresses, names, cookies, message contents or files.

## From the web view's session to Photos

1. Include `NSPhotoLibraryAddUsageDescription`. On a tap check `PHPhotoLibrary.authorizationStatus(for: .addOnly)` and request `PHPhotoLibrary.requestAuthorization(for: .addOnly)` only if undetermined. Ask only to add. If denied or restricted, answer immediately. Never present a share sheet, a confirmation or a Settings dialog.
2. Read the current session from this web view's `configuration.websiteDataStore.httpCookieStore` for each save. Use only unexpired cookies applicable to the checked URL, respecting domain, path and Secure, including HttpOnly cookies. Use an ephemeral `URLSession` isolated from shared cookies and caches. The page supplies no credentials. The service decides whether this reader may still see the file.
3. GET the checked URL with a `URLSessionDownloadTask` that streams to a temporary file. Refuse redirects in the session delegate. Require a complete HTTP 200 response at the checked address. Verify its media type and validate the image from the file against the requested type. There is no file size limit in this call and no need to hold the whole file in memory.
4. Keep a private temporary file alive through the Photos completion callback. Move the download out of the callback's temporary location before returning from it. Use `PHPhotoLibrary.performChanges` and `PHAssetCreationRequest.addResource(with: .photo, fileURL:options:)` with the original file so its format and animation survive. Use the suggested name only as `originalFilename`. Clean up on success, cancellation and failure.

## One write, one reply

Resolve the promise exactly once with one field.

| Reply | Meaning |
| --- | --- |
| `{ saved: true }` | The Photos transaction completed successfully. Only now can the page say 已保存到相册. |
| `{ denied: true }` | Add access denied or restricted, including at write time. The page says 没有相册权限，请在系统设置里允许 Haiyo 添加照片. |
| `{ error: "busy" }` | Another operation prevents this one from starting. |
| `{ error: "download" }` | The download failed, redirected or returned an incomplete or unsuccessful response. |
| `{ error: "unreadable" }` | Invalid image or a mismatch of types. |
| `{ error: "failed" }` | Other file or Photos write failure. |

Keep the bridge's existing rejections `forbidden` for a disallowed caller or address, `malformed` for bad arguments and `unknown` for an unimplemented call.

The viewer and menu share the wait by picture URL. The page allows **ten minutes** for the native answer, as for the picker. Permission, a large original on a slow connection and the Photos write all take time. This timer only releases the button if the shell never answers. It cannot cancel a write. Errors, refusals, malformed replies and timeouts give 没能保存，再试一次. Ignore a late answer. Never retry or start a download automatically, since the first write could still succeed.
