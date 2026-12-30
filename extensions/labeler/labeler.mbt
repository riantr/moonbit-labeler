///| ---------------------------------------------------------------
/// MoonBit Labeler — backend extension
///
/// Exposes filesystem operations the frontend needs to:
///   - list image files in a folder
///   - read image bytes (as base64) for display
///   - read / write JSON annotation files
///   - list videos + read a single frame from a video via ffmpeg
///
/// IPC contract: each op is invoked as `ext:labeler/<op>` with a
/// JSON payload. The reply is also JSON.
/// ---------------------------------------------------------------

///| --- IPC payloads ---

///|
/// Request to list images in a directory. Empty `extensions` = default set.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ListImagesRequest {
  path : String
  extensions : Array[String]?
}

///|
/// One image entry returned by `list_images`.
#derive(ToJson, Eq, Debug)
pub struct ImageEntry {
  name : String
  path : String
  ext : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct ListImagesReply {
  folder : String
  images : Array[ImageEntry]
}

///|
/// Request to read an image as base64 (used as a `data:` URL fallback
/// when the webview cannot load `file://` URLs).
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadImageRequest {
  path : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct ReadImageReply {
  path : String
  /// base64-encoded file bytes (no `data:` prefix)
  base64 : String
  mime : String
}

///|
/// Request a low-resolution thumbnail for sidebar / list previews.
/// Reuses ReadImageReply so the frontend can drop the result straight
/// into a `data:` URL. The backend resizes the source image to fit
/// within `max_edge` on its longest side, preserving aspect ratio.
/// This is the workhorse behind `image.thumb` — the small output
/// keeps the bytecode cost down (the old path shipped full-res JPGs
/// at ~250KB each, which 2580 thumbs = ~6.5MB of data to deserialize).
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadThumbRequest {
  path : String
  /// Longest-side pixel cap. 64-256 is the sensible range. Default 128.
  max_edge : Int32?
  /// JPEG quality 1-31 (lower is better). Default 5 (slightly worse
  /// than the main image path). Ignored for PNG source.
  quality : Int32?
}

///|
/// Request to read a text file (JSON label files).
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadTextRequest {
  path : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct ReadTextReply {
  path : String
  content : String
  found : Bool
}

///|
/// Request to write a text file (JSON label files).
#derive(FromJson, ToJson, Eq, Debug)
pub struct WriteTextRequest {
  path : String
  content : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct WriteTextReply {
  path : String
  bytes : Int32
}

///|
/// Request to read the label JSON for an image. The label path is
/// derived automatically:
///   `Image@X/<basename>.jpg` -> `Label@X/<basename>.json`
/// If the folder layout does not match the `Image@<name>` / `Label@<name>`
/// convention, the sibling-label fallback is used.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadLabelRequest {
  image_path : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct ReadLabelReply {
  image_path : String
  label_path : String
  content : String
  found : Bool
}

///|
/// Request to write the label JSON for an image. The label path is
/// resolved the same way as in `read_label`.
#derive(FromJson, ToJson, Eq, Debug)
pub struct WriteLabelRequest {
  image_path : String
  content : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct WriteLabelReply {
  image_path : String
  label_path : String
  bytes : Int32
}

///|
/// Parse a label JSON text and return a normalized, modern-schema JSON
/// text. This is the shared entry point used by the frontend to avoid
/// keeping a parallel hand-rolled parser in JS. Accepts both legacy
/// `points: "x,y;x,y;..."` and modern `points: [[x, y], ...]` shapes,
/// infers missing `shape` from point count, mints missing `id`s, and
/// strips UTF-8 BOMs.

///|
/// Request shape for `ext:labeler/parse_label`. Mirrors the JS call
/// in `label.js::parseLabel` — `fallback_img_name` is used when the
/// incoming JSON omits `img_name` (e.g. a brand-new empty label).
#derive(FromJson, ToJson, Eq, Debug)
pub struct ParseLabelRequest {
  text : String
  fallback_img_name : String
}

///|
/// Reply shape for `parse_label`. The bridge wraps this in
/// `{ ok: true, label_text: ... }` on success, so the JS side can
/// `JSON.parse(reply.label_text)` and use the normalized schema
/// directly without re-implementing the normalizer in JS.
///
/// `err` is non-empty when parsing/validation fails. The handler
/// returns the error inside the reply (rather than `raise`ing) so
/// the CEF bridge can surface the detail in `reply.err` to the
/// frontend. The proton CEF bridge (`MbtProcessHost::
/// dispatch_error_message` in `proton/core/mbt_process_host.mbt:204`)
/// strips the detail off `HandlerFailed` errors and renders them as
/// just `"op <name> failed"` — the frontend then sees the generic
/// fallback "serialize_label failed" / "parse_label failed" with no
/// diagnostic. Routing the error through a reply field instead
/// works around that bridge limitation without forking the IPC
/// library.
#derive(ToJson, Eq, Debug)
pub struct ParseLabelReply {
  label_text : String
  err : String
}

///|
/// Request shape for `ext:labeler/serialize_label`. The frontend
/// `JSON.stringify`s the in-memory label, hands the text here, and
/// gets the round-tripped, modern-schema text back so the on-disk
/// JSON always has `id` / `shape` / integer pixel coords.
#derive(FromJson, ToJson, Eq, Debug)
pub struct SerializeLabelRequest {
  label_text : String
}

///|
/// Reply shape for `serialize_label`.
///
/// `err` is non-empty when normalization fails. The handler returns
/// the error inside the reply (rather than `raise`ing) so the CEF
/// bridge can surface the detail in `reply.err` to the frontend.
/// See the matching note on `ParseLabelReply` for why this matters.
#derive(ToJson, Eq, Debug)
pub struct SerializeLabelReply {
  text : String
  err : String
}

///|
/// IPC handler for `ext:labeler/parse_label`. Returns the
/// (text, err) tuple from `parse_label_text` directly rather than
/// `raise`ing — see the note on `ParseLabelReply` for why the CEF
/// bridge's error-detail loss otherwise hides the actual reason
/// the call failed.
fn op_parse_label(req : ParseLabelRequest) -> ParseLabelReply {
  try {
    let (text, err) = parse_label_text(req.text, req.fallback_img_name)
    { label_text: text, err, }
  } catch {
    e => { label_text: "", err: e.to_string(), }
  }
}

///|
/// IPC handler for `ext:labeler/serialize_label`. Returns the
/// (text, err) tuple from `serialize_label_text` directly rather
/// than `raise`ing — see the note on `ParseLabelReply` for why the
/// CEF bridge's error-detail loss otherwise hides the actual reason
/// the call failed.
fn op_serialize_label(req : SerializeLabelRequest) -> SerializeLabelReply {
  try {
    let (text, err) = serialize_label_text(req.label_text)
    { text, err, }
  } catch {
    e => { text: "", err: e.to_string(), }
  }
}

///|
/// Default image extensions when the frontend doesn't pass a list.
let default_image_extensions : Array[String] = [
  ".jpg", ".jpeg", ".png", ".bmp", ".webp", ".gif",
]

///|
/// Default video extensions scanned by `list_videos`.
let default_video_extensions : Array[String] = [
  ".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v",
]

///|
/// Fallback class list used when no label files have been scanned yet.
/// Order matches the most common classes observed in the CARS dataset.
let fallback_classes : Array[String] = [
  "scissors", "knife_straight", "knife_folded", "knife_blade", "knife_other", "lithium_cell_charger_square",
  "lithium_cell_charger_cylinder", "liquid_bottle_plastic", "liquid_thermos_cup_metal",
  "lighter_plastic",
]

///|
/// Request to enumerate all distinct class names used in the label files
/// under the sibling `Label@<name>` directory.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ScanClassesRequest {
  image_path : String?
}

///|
/// One class with its frequency. `color` is an optional `#RRGGBB`
/// string; empty when the source has no color (e.g. JSON files or a
/// label-folder scan that can't recover one).
#derive(ToJson, Eq, Debug)
pub struct ClassInfo {
  name : String
  count : Int32
  color : String
}

///|
/// Reply containing the label directory that was scanned and the
/// distinct classes (sorted by count desc).
#derive(ToJson, Eq, Debug)
pub struct ScanClassesReply {
  label_dir : String
  classes : Array[ClassInfo]
}

///|
/// Request to write the user's curated class list to `<image_folder>/classes.json`.
#derive(FromJson, ToJson, Eq, Debug)
pub struct SaveClassesRequest {
  image_path : String
  classes : Array[String]
}

///|
/// Result of `save_classes`. `path` is the absolute path of the written
/// file (may be empty if the destination couldn't be determined).
#derive(ToJson, Eq, Debug)
pub struct SaveClassesReply {
  path : String
  written : Int32
}

///|
/// Request to read the user-curated class list. If no `classes.json` is
/// present, the backend falls back to scanning the sibling `Label@<rest>`
/// folder (the same path as `scan_classes`).
#derive(FromJson, ToJson, Eq, Debug)
pub struct LoadClassesRequest {
  image_path : String
}

///|
/// Result of `load_classes`. `path` is the file that was read (or "" if
/// neither the curated file nor any label file was available). `classes`
/// carries the merged class list; `from_curated` is `true` when the
/// curated file was the source, `false` when the result came from a
/// label-folder scan.
#derive(ToJson, Eq, Debug)
pub struct LoadClassesReply {
  path : String
  classes : Array[ClassInfo]
  from_curated : Bool
}

///|
/// Request to read a class list from an arbitrary file path (typically
/// picked via the frontend's `<input type="file">` element).
#derive(FromJson, ToJson, Eq, Debug)
pub struct LoadClassesFromFileRequest {
  path : String
}

///|
/// Request to enumerate video files. `Video@<name>/*.mp4` is the
/// conventional folder layout. Sibling-folder fallback applies.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ListVideosRequest {
  path : String
  extensions : Array[String]?
}

///|
/// One video entry returned by `list_videos`. The frontend decides
/// when (and whether) to call `read_video_info` to populate metadata.
#derive(ToJson, Eq, Debug)
pub struct VideoEntry {
  name : String
  path : String
  ext : String
  size_bytes : Int32
}

///|
#derive(ToJson, Eq, Debug)
pub struct ListVideosReply {
  folder : String
  videos : Array[VideoEntry]
}

///|
/// Request metadata for a single video. Implemented via `ffprobe -v error
/// -print_format json -show_streams -show_format <path>` and a small
/// string parser. The reply fields are best-effort: missing / unparseable
/// values surface as `0` / `""`.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadVideoInfoRequest {
  path : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct ReadVideoInfoReply {
  path : String
  /// Duration in milliseconds.
  duration_ms : Int32
  /// Effective frames per second (best of r_frame_rate / avg_frame_rate).
  fps : Double
  /// Total frame count. Computed as round(fps * duration_seconds), with
  /// a min of 1 to keep timelines usable.
  frame_count : Int32
  width : Int32
  height : Int32
  /// Codec fourcc as a string (e.g. "h264"). Empty if unknown.
  codec : String
  /// True when ffprobe finished cleanly and a video stream was found.
  ok : Bool
  /// Machine-readable failure reason, empty on success. One of
  /// `tool_not_found`, `tool_failed`, `bad_request`.
  error : String
  /// Human-readable detail about the failure. Empty on success.
  message : String
}

///|
/// Request a single frame as a base64-encoded JPEG. Internally invokes
/// `ffmpeg -ss <sec> -i <path> -frames:v 1 -q:v 3 -y <tmp>`. The reply
/// is intentionally narrow: the same shape as `read_image` so the
/// frontend can re-use the data: URL fallback path.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ReadVideoFrameRequest {
  path : String
  frame : Int32
  /// Optional override JPEG quality (1-31, lower is better). Defaults to 3.
  quality : Int32?
}

///|
#derive(ToJson, Eq, Debug)
pub struct ReadVideoFrameReply {
  path : String
  frame : Int32
  base64 : String
  mime : String
  width : Int32
  height : Int32
  /// True when the frame was extracted. The op does **not** raise on a
  /// missing or broken ffmpeg: it reports the failure here so the
  /// frontend can show an actionable message instead of a generic
  /// "something went wrong".
  ok : Bool
  /// Machine-readable failure reason, empty on success. One of
  /// `tool_not_found`, `tool_failed`, `bad_request`.
  error : String
  /// Human-readable detail about the failure. Empty on success.
  message : String
}

///|
/// One annotation with a normalised `(shape, type, points)` triple.
/// Coordinates are image pixels (XY order). Used by the VOC/YOLO
/// exporters.
#derive(ToJson, Eq, Debug)
pub struct ExportAnn {
  shape : String
  type_ : String
  points : Array[(Double, Double)]
}

///|
/// Result of `export_voc_folder` / `export_yolo_folder`. The
/// `classes` field is the ordered list of distinct class names that
/// were written into `classes.txt` (YOLO) or into `<name>` elements
/// (VOC). The order matches `load_classes` so it stays stable across
/// export calls.
#derive(ToJson, Eq, Debug)
pub struct ExportReply {
  dest_folder : String
  exported_count : Int32
  skipped_count : Int32
  classes : Array[String]
}

///|
/// Make sure the directory exists; falls back to PowerShell if the
/// MoonBit async fs `mkdir` doesn't materialise the path. We hit this
/// edge case on Windows when the parent path lives in a folder the
/// async backend hasn't seen before.
///
/// Errors from `@fs.mkdir` are intentionally propagated (no `catch`)
/// so callers — `op_write_label`, `export_voc_internal`, and
/// `export_yolo_internal` — can surface a descriptive "cannot create
/// label/dest directory" message to the frontend instead of a later
/// "write_label failed: <@os_error>" that hides the real cause.
///
/// Note: MoonBit's `&&` is strict (both sides are evaluated even if
/// the left is false), so the existence-vs-kind check is split into
/// two ifs — otherwise calling `@fs.kind` on a non-existent path
/// raises `@os_error.OSError`, defeating the early-return path on
/// the first save.
async fn ensure_dir(path : String) -> Unit {
  if path == "" {
    return
  }
  if @fs.exists(path) {
    if @fs.kind(path) != @fs.Directory {
      fail("ensure_dir: '" + path + "' exists but is not a directory")
    }
    return
  }
  // `@fs.mkdir(..., recursive=true)` is the modern MoonBit path. It
  // was probed to work on `Image@CARS.Part.01`-style paths (with `@`
  // in the directory name) under moon 0.4.43, so the PowerShell
  // `New-Item -Force` round-trip is no longer needed here.
  @fs.mkdir(path, recursive=true)
}

///|
/// Decode one line of the `--stdio` JSON-RPC wire format.
///
/// The headless bridge reads raw bytes off stdin, and the conversion
/// back to text has exactly one correct answer: `@utf8.decode`.
/// `Bytes::to_string()` must NOT be used — it renders the *debug*
/// literal (`b"{\x22id\x22:1}"`), so every request would fail to parse
/// with a misleading "Invalid character 'b' at line 1, column 0".
///
/// Returns `None` for input that is not valid UTF-8, which the bridge
/// treats as an unusable line.
///
/// A leading UTF-8 BOM is stripped — and so is a *stack* of them.
/// Windows PowerShell 5.1 encodes strings piped into a native executable
/// with `$OutputEncoding`, which is a `System.Text.UTF8Encoding` that
/// emits the `EF BB BF` preamble; on top of that, `Get-Content
/// -Encoding UTF8` can hand back a string that already starts with
/// U+FEFF. The first request line therefore arrives with two BOMs in
/// front and would otherwise be rejected with "Invalid character
/// '﻿' at line 1, column 0". Every other line is unaffected,
/// which makes the failure look like a dropped request rather than an
/// encoding problem.
///
/// This lives in the backend rather than in `app/` because the `app`
/// package is an executable: it links the Proton/CEF runtime, so it is
/// excluded from the CI test scope (the ubuntu job has no CEF SDK).
/// A helper here is covered by the `extensions/labeler` suite instead.
pub fn decode_stdio_line(bytes : Bytes) -> String? {
  let text = @utf8.decode(bytes) catch { _ => return None }
  Some(strip_bom(text))
}

///| --- string helpers ---

///|
fn lower(s : String) -> String {
  let buf = StringBuilder()
  for c in s {
    if c >= 'A' && c <= 'Z' {
      buf.write_char(Int32::unsafe_to_char(c.to_int() + 32))
    } else {
      buf.write_char(c)
    }
  }
  buf.to_string()
}

///|
/// Upper-case helper for color normalization (color hex).
fn upper(s : String) -> String {
  let buf = StringBuilder()
  for c in s {
    if c >= 'a' && c <= 'z' {
      buf.write_char(Int32::unsafe_to_char(c.to_int() - 32))
    } else {
      buf.write_char(c)
    }
  }
  buf.to_string()
}

///|
fn is_image_ext(name : String, exts : Array[String]) -> Bool {
  let lname = lower(name)
  for ext in exts {
    if lname.has_suffix(ext) {
      return true
    }
  }
  false
}

///|
fn is_video_ext(name : String, exts : Array[String]) -> Bool {
  let lname = lower(name)
  for ext in exts {
    if lname.has_suffix(ext) {
      return true
    }
  }
  false
}

///|
/// Returns the file extension including the leading `.`, or `""`.
/// Walks the string char-by-char so the function is independent of
/// the moonbitlang/x encoding package (avoids a moon toolchain
/// compatibility surface for what is really a Unicode-aware byte
/// index scan).
fn ext_of(name : String) -> String {
  let mut dot = -1
  let mut i = 0
  for c in name {
    if c == '.' {
      dot = i
    }
    i = i + 1
  }
  if dot < 0 {
    ""
  } else {
    let buf = StringBuilder()
    let mut k = 0
    for c in name {
      if k >= dot {
        buf.write_char(c)
      }
      k = k + 1
    }
    buf.to_string()
  }
}

///|
/// Join a folder and a name with exactly one separator.
///
/// The separator follows the style the folder already uses -- the same
/// rule the label-path helpers apply (`image_path_to_label_path`,
/// `video_path_to_label_path`, `derive_label_dir_from_media_dir`): a
/// backslash in the folder means a Windows path, anything else means a
/// POSIX path. A folder that already ends with a separator gets none
/// added.
///
/// This used to hardcode "\\". That is right on Windows and wrong
/// everywhere else: on Linux the joined name became a single filename
/// with a backslash in it, so every op that reads a file by a joined
/// path found nothing. The class scan of a dataset showed it first --
/// `scan_classes` read `<label dir>\<name>.json`, missed every file,
/// and silently answered with the built-in seed list. The same hole
/// sat under `list_images`, `list_videos`, `load_classes` and the
/// batch exporters.
fn join_path(folder : String, name : String) -> String {
  if folder.has_suffix("/") || folder.has_suffix("\\") {
    folder + name
  } else if folder.contains("\\") {
    folder + "\\" + name
  } else {
    folder + "/" + name
  }
}

///|
/// --- base64 encoding (RFC 4648, with padding) ---
fn base64_encode(data : Bytes) -> String {
  let alphabet : FixedArray[Char] = [
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P',
    'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'a', 'b', 'c', 'd', 'e', 'f',
    'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v',
    'w', 'x', 'y', 'z', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '/',
  ]
  let buf = StringBuilder()
  let mut i = 0
  while i + 2 < data.length() {
    let b0 = data[i].to_int()
    let b1 = data[i + 1].to_int()
    let b2 = data[i + 2].to_int()
    let c0 = (b0 & 0xFC) >> 2
    let c1 = ((b0 & 0x03) << 4) | (b1 >> 4)
    let c2 = ((b1 & 0x0F) << 2) | (b2 >> 6)
    let c3 = b2 & 0x3F
    buf.write_char(alphabet[c0])
    buf.write_char(alphabet[c1])
    buf.write_char(alphabet[c2])
    buf.write_char(alphabet[c3])
    i = i + 3
  }
  let rem = data.length() - i
  if rem == 1 {
    let b0 = data[i].to_int()
    let c0 = (b0 & 0xFC) >> 2
    let c1 = (b0 & 0x03) << 4
    buf.write_char(alphabet[c0])
    buf.write_char(alphabet[c1])
    buf.write_char('=')
    buf.write_char('=')
  } else if rem == 2 {
    let b0 = data[i].to_int()
    let b1 = data[i + 1].to_int()
    let c0 = (b0 & 0xFC) >> 2
    let c1 = ((b0 & 0x03) << 4) | (b1 >> 4)
    let c2 = (b1 & 0x0F) << 2
    buf.write_char(alphabet[c0])
    buf.write_char(alphabet[c1])
    buf.write_char(alphabet[c2])
    buf.write_char('=')
  }
  buf.to_string()
}

///|
/// PowerShell's `-EncodedCommand` expects a Base64 string of the
/// script encoded as UTF-16LE. This is the BOM-safe way to ship a
/// non-trivial script across `powershell.exe -Command` (which parses
/// the input as the local code page and chokes on leading UTF-8 BOMs
/// that show up when our Moon string literals hit the wire).
fn ps_encode_command(script : String) -> String {
  // UTF-16LE bytes, no BOM (PowerShell's -EncodedCommand rejects BOMs).
  let bytes : Array[Byte] = []
  for ch in script {
    let code = ch.to_int()
    bytes.push((code & 0xFF).to_byte())
    bytes.push(((code >> 8) & 0xFF).to_byte())
  }
  base64_encode(Bytes::from_array(bytes))
}

///|
fn mime_for(name : String) -> String {
  let lower_name = lower(name)
  if lower_name.has_suffix(".jpg") || lower_name.has_suffix(".jpeg") {
    "image/jpeg"
  } else if lower_name.has_suffix(".png") {
    "image/png"
  } else if lower_name.has_suffix(".bmp") {
    "image/bmp"
  } else if lower_name.has_suffix(".webp") {
    "image/webp"
  } else if lower_name.has_suffix(".gif") {
    "image/gif"
  } else {
    "application/octet-stream"
  }
}

///|
/// --- ops ---
// Each op_* handler is intended to be wired into an external IPC layer
// (HTTP server, Proton extension, WASM bridge, ...) by the consumer of
// this library. When the package is checked in isolation — without such
// a layer registering them — every op_* is reported as unused. Suppress
// that warning so the library is usable standalone.
#warnings("-unused_value")
async fn op_list_images(req : ListImagesRequest) -> ListImagesReply {
  let exts = match req.extensions {
    Some(list) if list.length() > 0 => list
    _ => default_image_extensions
  }
  let names = @fs.readdir(req.path, include_hidden=false, sort=true)
  let images : Array[ImageEntry] = []
  for name in names {
    if !is_image_ext(name, exts) {
      continue
    }
    let full = join_path(req.path, name)
    images.push({ name, path: full, ext: ext_of(name), })
  }
  { folder: req.path, images, }
}

///|
#warnings("-unused_value")
async fn op_read_image(req : ReadImageRequest) -> ReadImageReply {
  let data = @fs.read_binary(req.path) catch {
    err => fail("read_image failed: " + err.to_string())
  }
  let bytes = data
  { path: req.path, base64: base64_encode(bytes), mime: mime_for(req.path), }
}

///|
/// Read a downscaled thumbnail. Pure-MoonBit pipeline: decode the
/// source (JPEG / PNG / BMP / GIF / QOI / TGA via buildliming),
/// bilinear-resize to fit inside `max_edge`, re-encode as BMP, base64
/// the result for the frontend to drop into a data: URL.
///
/// The output is BMP rather than JPEG because buildliming's encoder
/// set is BMP / QOI (no JPEG encoder). BMP is browser-native — the
/// frontend feeds it to <img>/createImageBitmap and never notices
/// the difference. At 128px the BMP payload is typically <20 KB,
/// comparable to what ffmpeg's `q:v 5` JPEG produced.
#warnings("-unused_value")
async fn op_read_thumb(req : ReadThumbRequest) -> ReadImageReply {
  let max_edge = match req.max_edge {
    Some(v) if v >= 32 && v <= 1024 => v
    _ => 128
  }
  // Read the source as bytes; let buildliming auto-detect the format.
  let data = @fs.read_binary(req.path) catch {
    err => {
      // Surface as empty reply so the frontend's loadThumbFallback
      // can fall back to read_image (full-res file:// URL).
      let _ = err
      return { path: req.path, base64: "", mime: "image/bmp", }
    }
  }
  let raw = data
  let img = decode_for(req.path, raw) catch {
    _ => return { path: req.path, base64: "", mime: "image/bmp", }
  }
  let w = img.width
  let h = img.height
  if w <= 0 || h <= 0 {
    return { path: req.path, base64: "", mime: "image/bmp", }
  }
  // Compute the new size preserving aspect ratio. `max_edge` is the
  // longest-side cap; the other dimension scales proportionally.
  let nw = if w >= h {
    max_edge
  } else {
    (w.to_double() * max_edge.to_double() / h.to_double()).to_int()
  }
  let nh = if h >= w {
    max_edge
  } else {
    (h.to_double() * max_edge.to_double() / w.to_double()).to_int()
  }
  let nw_final = if nw < 1 { 1 } else { nw }
  let nh_final = if nh < 1 { 1 } else { nh }
  // Skip resize when the source is already smaller than the cap —
  // saves the bilinear pass entirely.
  let resized = if w <= max_edge && h <= max_edge {
    img
  } else {
    img.resize_bilinear(nw_final, nh_final)
  }
  let bmp = @moonbit_image.encode_bmp(resized) catch {
    err => fail("read_thumb encode_bmp failed: " + err.to_string())
  }
  { path: req.path, base64: base64_encode(bmp), mime: "image/bmp", }
}

///| --- riantr/moonbit_image integration (bypass path) ---
///
/// Two new ops that route through the shared `riantr/moonbit_image@0.3.4`
/// mooncake instead of the ffmpeg/file:// path. They are registered
/// alongside the existing ops but never called from the default code
/// path — the frontend opts in via a settings flag (`imageRenderMode`).
///
/// Why have them at all? The shared decoder:
///   - decodes fully to RGBA8 in pure MoonBit (no subprocess, no FFI),
///   - supports BMP / QOI / TGA / PNG / GIF / JPEG / ICO / TIFF via
///     one `decode_*` call,
///   - can resize to a target dimension with bilinear / nearest,
///   - can re-encode to BMP / QOI without leaving the language.
/// Useful for future work where we want to:
///   - skip the CEF file:// cascade and ship a single data: URL,
///   - bake a custom low-res pipeline into the export step,
///   - ship image diffs/snapshots for unit tests.
/// Trade-off: the library only writes BMP / QOI (no PNG encoder yet).
/// Browsers accept both via `<img>` / canvas / createImageBitmap, so we
/// ship BMP — uncompressed, similar size to PNG for our X-ray data
/// and supported in every CEF release we care about.

///|
/// Decode the image at full resolution into RGBA8. We piggyback on
/// `ReadImageReply` so the frontend can drop the result into a
/// `data:` URL using the same `mime` field as the existing read_image
/// reply. The returned `base64` is a BMP re-encoded from the RGBA
/// buffer (buildliming/image doesn't ship a PNG encoder, so we go
/// BMP — 24-bit when fully opaque, 32-bit otherwise).
#derive(FromJson, ToJson, Eq, Debug)
pub struct DecodeImageRequest {
  path : String
}

///|
#warnings("-unused_value")
async fn op_decode_image(req : DecodeImageRequest) -> ReadImageReply {
  let data = @fs.read_binary(req.path) catch {
    err => fail("decode_image read failed: " + err.to_string())
  }
  let raw = data
  let img = decode_for(req.path, raw) catch {
    err => fail("decode_image decode failed: " + err.to_string())
  }
  // Re-encode to BMP so the frontend can drop the bytes into a
  // data: URL. The frontend then draws the BMP into a canvas at
  // any size it likes via object-fit: contain.
  let bmp = @moonbit_image.encode_bmp(img) catch {
    err => fail("decode_image encode_bmp failed: " + err.to_string())
  }
  { path: req.path, base64: base64_encode(bmp), mime: "image/bmp", }
}

///|
/// Decode + resize + BMP encode. Longest-side cap, same convention
/// as op_read_thumb. The BMP comes back ready to drop into a
/// `data:` URL. Internally uses buildliming/image's resize with
/// bilinear interpolation by default, which is cheap (no ffmpeg
/// subprocess) and gives visually fine output at thumbnail sizes.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ResizeImageRequest {
  path : String
  max_edge : Int32?
  /// "Nearest" | "Bilinear" | "Bicubic". Defaults to Bilinear.
  /// (Bicubic falls back to bilinear — buildliming has no bicubic
  /// kernel, and the visual difference is invisible at our sizes.)
  resize_method : String?
}

///|
#warnings("-unused_value")
async fn op_resize_image(req : ResizeImageRequest) -> ReadImageReply {
  let max_edge = match req.max_edge {
    Some(v) if v >= 16 && v <= 4096 => v
    _ => 256
  }
  let raw = @fs.read_binary(req.path) catch {
    err => fail("resize_image read failed: " + err.to_string())
  }
  let bytes = raw
  let img = decode_for(req.path, bytes) catch {
    err => fail("resize_image decode failed: " + err.to_string())
  }
  let w = img.width
  let h = img.height
  if w <= 0 || h <= 0 {
    return { path: req.path, base64: "", mime: "image/bmp", }
  }
  let scale = max_edge.to_double() / w.to_double()
  let nh = if scale >= 1.0 { h } else { (h.to_double() * scale).to_int() }
  let nw = if scale >= 1.0 { w } else { max_edge }
  let resized = match req.resize_method {
    Some("Nearest") => img.resize_nearest(nw, nh)
    // "Bilinear" or "Bicubic" both → bilinear. The visual delta at
    // thumbnail sizes isn't worth carrying a second kernel for.
    _ => img.resize_bilinear(nw, nh)
  }
  let bmp = @moonbit_image.encode_bmp(resized) catch {
    err => fail("resize_image encode_bmp failed: " + err.to_string())
  }
  { path: req.path, base64: base64_encode(bmp), mime: "image/bmp", }
}

///|
/// Pick the right decoder by file extension. Errors are raised as
/// `Failure` (the buildliming error type); we let the caller wrap
/// them.
fn decode_for(path : String, raw : Bytes) -> @moonbit_image.Image raise {
  let ext = ext_of(path).to_lower()
  match ext {
    ".png" => @moonbit_image.decode_png(raw)
    ".jpg" | ".jpeg" => @moonbit_image.decode_jpeg(raw)
    ".bmp" => @moonbit_image.decode_bmp(raw)
    ".gif" => @moonbit_image.decode_gif(raw)
    ".qoi" => @moonbit_image.decode_qoi(raw)
    ".tga" => @moonbit_image.decode_tga(raw)
    _ => fail("decode_image: unsupported format '" + ext + "'")
  }
}

///|
#warnings("-unused_value")
async fn op_read_text(req : ReadTextRequest) -> ReadTextReply {
  if !@fs.exists(req.path) {
    return { path: req.path, content: "", found: false, }
  }
  let data = @fs.read_binary(req.path) catch {
    _ => return { path: req.path, content: "", found: false, }
  }
  let text = @utf8.decode(data) catch {
    err =>
      return {
        path: req.path,
        content: "decode error: " + @debug.to_string(err),
        found: true,
      }
  }
  { path: req.path, content: text, found: true, }
}

///|
#warnings("-unused_value")
async fn op_write_text(req : WriteTextRequest) -> WriteTextReply {
  // Direct MoonBit @fs.write_file, UTF-8 encoded. (Earlier revisions
  // routed through PowerShell + base64 to dodge a PS 5.1 quoting bug
  // and a long-since-fixed async-fs path bug; the current async fs
  // handles UTF-8 String writes correctly even for paths containing
  // `@`, so the indirection is no longer needed.)
  @fs.write_text(req.path, req.content, create_mode=@fs.CreateOrTruncate) catch {
    err => fail("write_text failed: " + err.to_string())
  }
  { path: req.path, bytes: req.content.length(), }
}

///|
/// Returns the last index of `c` in `s`, or `-1` if not found.
fn last_index_of(s : String, c : Char) -> Int32 {
  let mut result = -1
  let mut i = 0
  for ch in s {
    if ch == c {
      result = i
    }
    i = i + 1
  }
  result
}

///|
/// Splits on either `/` or `\`, returning the slice up to (exclusive)
/// of the last separator and the slice after it. The separator used is
/// the one that appears later in the string.
fn split_dir_name(path : String) -> (String, String) {
  let last_slash = last_index_of(path, '/')
  let last_back = last_index_of(path, '\\')
  let last_sep = if last_slash >= last_back { last_slash } else { last_back }
  if last_sep < 0 {
    ("", path)
  } else {
    (path[:last_sep].to_owned(), path[last_sep + 1:].to_owned())
  }
}

///|
/// Splits the basename into (stem, ext). If no `.`, ext is "".
fn split_stem_ext(basename : String) -> (String, String) {
  let dot = last_index_of(basename, '.')
  if dot <= 0 {
    (basename, "")
  } else {
    (basename[:dot].to_owned(), basename[dot:].to_owned())
  }
}

///|
/// Resolve the label directory of a media directory.
///
/// Pure: given a directory that holds images or videos, return the
/// directory to scan for `.json` label files. The two conventions:
///
///   `Image@<rest>/` or `Video@<rest>/`  →  `<parent>/Label@<rest>/`
///   `anything_else/`                   →  `anything_else/`
///
/// A video dataset follows the *same* pairing as an image dataset:
/// `video_path_to_label_path` writes `<stem>.json` into the sibling
/// `Label@<rest>/`. So the class scan has to look there too. When the
/// `Video@` prefix was not understood, a video dataset resolved to its
/// own media folder — a folder that holds no label documents at all.
/// The class sidebar then fell back to the built-in seed list, the
/// video's own classes never appeared, and every count stayed at 0.
///
/// The in-folder branch is the explicit fallback for directories that
/// don't follow the dataset-style `Image@<name>` / `Label@<name>`
/// pairing — the labeler writes `<basename>.json` next to the media
/// (see `image_path_to_label_path`), so the scan must read from the
/// same folder.
///
/// Exposed as `pub fn` so the blackbox suite can lock every branch
/// without any filesystem setup. The async FS wrapper
/// `derive_label_dir_for_scan` is the only entry point the scan and
/// export ops call; this pure helper is the actual contract.
pub fn derive_label_dir_from_media_dir(media_dir : String) -> String {
  let (parent, leaf) = split_dir_name(media_dir)
  // Both dataset prefixes map to the same label folder — only the
  // prefix that tells the two media kinds apart differs. A bare
  // `Image@` / `Video@` (empty `<rest>`) is not a dataset folder, so
  // it falls through to the in-folder branch.
  let rest = if leaf.has_prefix("Image@") && leaf.length() > 6 {
    Some(leaf[6:].to_owned())
  } else if leaf.has_prefix("Video@") && leaf.length() > 6 {
    Some(leaf[6:].to_owned())
  } else {
    None
  }
  match rest {
    Some(r) => {
      let sep = if media_dir.contains("\\") { "\\" } else { "/" }
      if parent == "" {
        "Label@" + r
      } else {
        parent + sep + "Label@" + r
      }
    }
    None =>
      // In-folder: labels live next to the media dir itself. This
      // branch is what was broken in the old `derive_label_dir_for_scan`
      // — when the export ops passed a dir path, the old code fell
      // through to `image_path_to_label_path` which re-interpreted the
      // directory as a file and returned the **parent** of the image
      // dir as the label dir. The export then silently found no
      // labels and reported `exported_count: 0`.
      media_dir
  }
}

///|
/// The image-side name of `derive_label_dir_from_media_dir`.
///
/// Kept because the module is published: renaming a `pub fn` would
/// break every consumer of `riantr/moonbit_labeler`. It handles the
/// `Video@` prefix as well — both media kinds follow the same folder
/// pairing.
pub fn derive_label_dir_from_image_dir(image_dir : String) -> String {
  derive_label_dir_from_media_dir(image_dir)
}

///|
/// Accepts either a directory path (`D:/x/Image@Foo`, `D:/x/Video@Foo`)
/// or a file path (`D:/x/Image@Foo/1800003_0.jpg`,
/// `D:/x/Video@Foo/clip_001.mp4`). Returns the sibling `Label@Foo`
/// directory, or the in-folder path if the dir doesn't follow the
/// `Image@<rest>` / `Video@<rest>` convention, or "" if neither a
/// media dir nor a containing file path can be located.
async fn derive_label_dir_for_scan(p : String) -> String {
  // Case 1: p is an existing directory.
  if @fs.exists(p) && @fs.kind(p) == @fs.Directory {
    return derive_label_dir_from_media_dir(p)
  }
  // Case 2: p is (or claims to be) a file path — resolve to its
  // parent dir, then run the same pure derivation.
  let (parent, _) = split_dir_name(p)
  if parent == "" {
    return ""
  }
  if @fs.exists(parent) && @fs.kind(parent) == @fs.Directory {
    return derive_label_dir_from_media_dir(parent)
  }
  ""
}

///|
/// Resolve the *image* directory for a path that may be a directory
/// (`D:/x/Image@Foo`) or a file inside it (`D:/x/Image@Foo/1800003_0.jpg`).
/// Returns the directory itself, or "" if we can't tell. The result is
/// the destination folder for `classes.json`.
async fn derive_image_dir(p : String) -> String {
  if @fs.exists(p) && @fs.kind(p) == @fs.Directory {
    return p
  }
  let (dir, _) = split_dir_name(p)
  if @fs.exists(dir) && @fs.kind(dir) == @fs.Directory {
    return dir
  }
  ""
}

///|
/// Derive the on-disk JSON path for an image, honoring the folder
/// convention documented in `op_read_label`:
///
///   `Image@X/<basename>.ext`  ->  `Label@X/<basename>.json`   (sibling dir)
///   `anything_else/<basename>.ext`  ->  `anything_else/<basename>.json`
///                                    (same folder as the image)
///
/// The second case is the explicit fallback for folders that don't follow
/// the `Image@<name>` / `Label@<name>` convention — the label is stored
/// alongside the image as a same-name JSON file. This keeps the labeler
/// usable on ad-hoc photo directories that don't have the dataset-style
/// `Image@…/Label@…` pair, and matches what the frontend displays when
/// `state.labelFolder` is empty (no detected sibling label dir).
///
/// The basename is preserved verbatim — `1800003_0.jpg` becomes
/// `1800003_0.json` (the `_0` is part of the CARS filename, not a
/// separate index suffix).
///
/// Exposed as `pub fn` so the black-box test suite can lock both
/// conventions against regressions; the in-folder case in particular
/// is easy to lose if someone "tidies" the empty-branch fallback.
pub fn image_path_to_label_path(image_path : String) -> String {
  let (dir, basename) = split_dir_name(image_path)
  let (stem, _ext) = split_stem_ext(basename)

  let (dir_parent, dir_leaf) = split_dir_name(dir)
  let sep = if dir.contains("\\") { "\\" } else { "/" }
  let new_leaf = if dir_leaf.has_prefix("Image@") {
    "Label@" + dir_leaf[6:].to_owned()
  } else {
    ""
  }
  let label_basename = stem + ".json"
  if new_leaf == "" {
    // Fallback: keep the dir, just swap the extension.
    if dir == "" {
      label_basename
    } else {
      dir + sep + label_basename
    }
  } else if dir_parent == "" {
    new_leaf + sep + label_basename
  } else {
    dir_parent + sep + new_leaf + sep + label_basename
  }
}

///|
/// Same as `image_path_to_label_path` but for `Video@X/<basename>.ext`
/// -> `Label@X/<basename>.json`. The convention is identical to images
/// (sibling `Label@<name>/` dir when the parent folder matches
/// `Video@<name>`, same-folder `.json` otherwise); the basename is
/// preserved verbatim. Promoted to `pub fn` for the same reason as
/// `image_path_to_label_path`.
pub fn video_path_to_label_path(video_path : String) -> String {
  let (dir, basename) = split_dir_name(video_path)
  let (stem, _ext) = split_stem_ext(basename)

  let (dir_parent, dir_leaf) = split_dir_name(dir)
  let sep = if dir.contains("\\") { "\\" } else { "/" }
  let new_leaf = if dir_leaf.has_prefix("Video@") {
    "Label@" + dir_leaf[6:].to_owned()
  } else {
    ""
  }
  let label_basename = stem + ".json"
  if new_leaf == "" {
    if dir == "" {
      label_basename
    } else {
      dir + sep + label_basename
    }
  } else if dir_parent == "" {
    new_leaf + sep + label_basename
  } else {
    dir_parent + sep + new_leaf + sep + label_basename
  }
}

///|
/// Resolve the on-disk label document path of an image *or* a video.
///
/// The two conventions are identical apart from the folder prefix:
/// `Image@X/<name>.ext` and `Video@X/<name>.ext` both map to
/// `Label@X/<name>.json`, and anything else keeps its label next to the
/// file.
///
/// The video-vs-image decision looks at the directory leaf first
/// (`Video@…`) and falls back to the file extension, so an ad-hoc path
/// still resolves. Promoted to `pub fn` because several ops need the
/// same answer and the class-revision op needs it for the *folder* it
/// sweeps as well.
pub fn label_path_for(path : String) -> String {
  let (dir, basename) = split_dir_name(path)
  let (_, dir_leaf) = split_dir_name(dir)
  let is_video = dir_leaf.has_prefix("Video@") ||
    lower(basename).has_suffix(".mp4") ||
    lower(basename).has_suffix(".mov") ||
    lower(basename).has_suffix(".mkv") ||
    lower(basename).has_suffix(".avi") ||
    lower(basename).has_suffix(".webm") ||
    lower(basename).has_suffix(".m4v")
  if is_video {
    video_path_to_label_path(path)
  } else {
    image_path_to_label_path(path)
  }
}

///|
#warnings("-unused_value")
async fn op_read_label(req : ReadLabelRequest) -> ReadLabelReply {
  let label_path = label_path_for(req.image_path)
  if !@fs.exists(label_path) {
    return {
      image_path: req.image_path,
      label_path,
      content: "",
      found: false,
    }
  }
  let data = @fs.read_binary(label_path) catch {
    _ =>
      return {
        image_path: req.image_path,
        label_path,
        content: "",
        found: false,
      }
  }
  let content = @utf8.decode(data) catch {
    err =>
      return {
        image_path: req.image_path,
        label_path,
        content: "decode error: " + @debug.to_string(err),
        found: true,
      }
  }
  { image_path: req.image_path, label_path, content, found: true, }
}

///|
#warnings("-unused_value")
async fn op_write_label(req : WriteLabelRequest) -> WriteLabelReply {
  let label_path = label_path_for(req.image_path)
  let (label_dir, _) = split_dir_name(label_path)
  if label_dir != "" {
    ensure_dir(label_dir) catch {
      e =>
        fail(
          "write_label: cannot create label directory '" +
          label_dir +
          "': " +
          e.to_string(),
        )
    }
  }
  // Direct MoonBit @fs.write_file, UTF-8 encoded. The async fs in
  // moon 0.4.43+ handles paths with `@` correctly, and the String ->
  // UTF-8 -> Bytes conversion preserves `"` and `\` without escape
  // round-trips.
  @fs.write_text(label_path, req.content, create_mode=@fs.CreateOrTruncate) catch {
    err => fail("write_label failed: " + err.to_string())
  }
  { image_path: req.image_path, label_path, bytes: req.content.length(), }
}

///|
/// Enumerate the distinct `type` strings across every label JSON in the
/// sibling `Label@<name>` directory. Counts are sorted descending. If the
/// label directory does not exist or is empty, returns the
/// `fallback_classes` so the UI still has something to pick from.
#warnings("-unused_value")
async fn op_scan_classes(req : ScanClassesRequest) -> ScanClassesReply {
  // image_path can be either a directory (e.g. `D:/x/Image@Foo`) or a file
  // (e.g. `D:/x/Image@Foo/1800003_0.jpg`). Handle both: if it's a directory
  // whose name starts with `Image@` or `Video@`, swap it for the sibling
  // `Label@<rest>`.
  let label_dir = match req.image_path {
    Some(p) if p.length() > 0 => derive_label_dir_for_scan(p)
    _ => ""
  }
  if label_dir == "" || !@fs.exists(label_dir) {
    let classes : Array[ClassInfo] = []
    for c in fallback_classes {
      classes.push({ name: c, count: 0, color: "", })
    }
    return { label_dir, classes, }
  }
  let names = @fs.readdir(label_dir, include_hidden=false, sort=false) catch {
    _ => []
  }
  let items : Array[(String, String)] = []
  for name in names {
    if !lower(name).has_suffix(".json") {
      continue
    }
    let full = join_path(label_dir, name)
    let data = @fs.read_binary(full) catch { _ => continue }
    let text = @utf8.decode(data) catch { _ => continue }
    items.push((full, text))
  }
  let entries = aggregate_label_entries(items)
  { label_dir, classes: entries, }
}

///|
/// Build a `ClassInfo` list from a pre-read list of (path, text) pairs.
/// `op_scan_classes` and `op_load_classes` both want the same shape; we
/// share the aggregation logic here and let callers handle the async
/// filesystem read.
fn aggregate_label_entries(items : Array[(String, String)]) -> Array[ClassInfo] {
  let counts : Map[String, Int32] = Map([])
  for pair in items {
    let (_, text) = pair
    let cleaned = if text.length() > 0 && text[0] == '\u{FEFF}' {
      text[1:].to_owned()
    } else {
      text
    }
    for k, v in collect_classes_from_text(cleaned) {
      let prev = counts.get(k).unwrap_or(0)
      counts[k] = prev + v
    }
  }
  let entries : Array[ClassInfo] = []
  for k, v in counts {
    entries.push({ name: k, count: v, color: "", })
  }
  entries.sort_by(fn(a, b) { b.count - a.count })
  for fallback in fallback_classes {
    if !counts.contains(fallback) {
      entries.push({ name: fallback, count: 0, color: "", })
    }
  }
  entries
}

///|
/// Persist a curated class list to `<image_folder>/classes.json` so the
/// user can reload it across sessions and share it with other folders.
#warnings("-unused_value")
async fn op_save_classes(req : SaveClassesRequest) -> SaveClassesReply {
  let image_dir = derive_image_dir(req.image_path)
  if image_dir == "" {
    fail("save_classes: cannot determine image folder for " + req.image_path)
  }
  // Build JSON. We escape a few characters minimally: class names are
  // alphanumeric + underscore, but be safe in case users type " or \.
  let dest = join_path(image_dir, "classes.json")
  // Direct MoonBit @fs.write_file, UTF-8 encoded. The previous
  // PowerShell + base64 path was a workaround for a long-fixed
  // async-fs path bug (paths containing `@`) and a PS 5.1 quoting
  // bug. The current async fs handles both correctly.
  @fs.write_text(
    dest,
    render_curated_classes(req.classes),
    create_mode=@fs.CreateOrTruncate,
  ) catch {
    err => fail("save_classes write failed: " + err.to_string())
  }
  { path: dest, written: req.classes.length(), }
}

///|
/// Render a class list in the curated-file format: a JSON object with
/// a single `classes` array, one name per line.
///
/// Shared by `op_save_classes` and the class-revision op, so a curated
/// file the rename touches keeps the exact shape `save_classes` writes.
fn render_curated_classes(names : Array[String]) -> String {
  let buf = StringBuilder()
  buf.write_string("{\n  \"classes\": [\n")
  let mut first = true
  for c in names {
    if !first {
      buf.write_string(",\n")
    }
    first = false
    buf.write_string("    \"")
    for ch in c {
      if ch == '"' || ch == '\\' {
        buf.write_char('\\')
      }
      buf.write_char(ch)
    }
    buf.write_string("\"")
  }
  buf.write_string("\n  ]\n}\n")
  buf.to_string()
}

///|
/// Load the user's curated class list. Order of resolution:
///   1. `<image_folder>/classes.json`  (curated, persists author intent)
///   2. sibling `Label@<name>/` directory scan  (auto-discovered)
///   3. `fallback_classes`               (seed list for an empty folder)
#warnings("-unused_value")
async fn op_load_classes(req : LoadClassesRequest) -> LoadClassesReply {
  let image_dir = derive_image_dir(req.image_path)
  if image_dir == "" {
    fail("load_classes: cannot determine image folder for " + req.image_path)
  }
  // (1) curated file
  let curated = join_path(image_dir, "classes.json")
  if @fs.exists(curated) {
    let raw = @fs.read_binary(curated) catch {
      err =>
        fail("load_classes: read " + curated + " failed: " + err.to_string())
    }
    let text = @utf8.decode(raw) catch { _ => "" }
    let parsed = parse_curated_classes(text)
    let entries : Array[ClassInfo] = []
    for p in parsed {
      let (name, color) = p
      entries.push({ name, count: 0, color, })
    }
    return { path: curated, classes: entries, from_curated: true, }
  }
  // (2) label-folder scan
  let label_dir = derive_label_dir_for_scan(req.image_path)
  if label_dir != "" && @fs.exists(label_dir) {
    let names = @fs.readdir(label_dir, include_hidden=false, sort=false) catch {
      _ => []
    }
    let items : Array[(String, String)] = []
    for name in names {
      if !lower(name).has_suffix(".json") {
        continue
      }
      let full = join_path(label_dir, name)
      let data = @fs.read_binary(full) catch { _ => continue }
      let text = @utf8.decode(data) catch { _ => continue }
      items.push((full, text))
    }
    let entries = aggregate_label_entries(items)
    if entries.length() > 0 {
      return { path: label_dir, classes: entries, from_curated: false, }
    }
  }
  // (3) fallback
  let entries : Array[ClassInfo] = []
  for c in fallback_classes {
    entries.push({ name: c, count: 0, color: "", })
  }
  { path: "", classes: entries, from_curated: false, }
}

///|
/// Load a class list from an arbitrary `classes.json` path picked by
/// the user (e.g. via a native file dialog). Same reply shape as
/// `op_load_classes` so the frontend can render the result uniformly.
#warnings("-unused_value")
async fn op_load_classes_from_file(
  req : LoadClassesFromFileRequest,
) -> LoadClassesReply {
  let path = req.path
  if path == "" {
    fail("load_classes_from_file: empty path")
  }
  if !@fs.exists(path) {
    fail("load_classes_from_file: file not found: " + path)
  }
  let raw = @fs.read_binary(path) catch {
    err =>
      fail(
        "load_classes_from_file: read " + path + " failed: " + err.to_string(),
      )
  }
  let text = @utf8.decode(raw) catch { _ => "" }
  let parsed = parse_curated_classes(text)
  let entries : Array[ClassInfo] = []
  for p in parsed {
    let (name, color) = p
    entries.push({ name, count: 0, color, })
  }
  { path, classes: entries, from_curated: true, }
}

///|
/// Result of parsing a curated class file. `name` is the class label,
/// `color` is a `#RRGGBB` string or "" when the format doesn't carry
/// colors (the legacy `{"classes":[...]}` JSON, for example).
type CuratedClass = (String, String) // (name, color)

///|
/// UTF-8 BOM (U+FEFF) as a Char literal.
let bom_char : Char = Int32::unsafe_to_char(0xFEFF)

///|
/// Extract class names from a curated file. Two formats supported:
///
///   1. JSON: `{"classes":["a","b"]}` — returns the names with empty
///      color. Hand-parsed to avoid pulling in `@json`.
///   2. TXT:  `id|name|#RRGGBB` per line (UTF-8, often with BOM).
///      `id` is ignored; we only need `name` and `#RRGGBB` color. The
///      color string is normalized to `#RRGGBB` (8-digit `#AARRGGBB`
///      input is accepted and the leading alpha pair is dropped).
///
/// Empty lines and lines starting with `#` are skipped as comments.
/// Format is auto-detected: if the first non-whitespace character is
/// `{`, treat as JSON; otherwise treat as TXT.
fn parse_curated_classes(text : String) -> Array[CuratedClass] {
  // Strip BOM if present
  let trimmed_text = if text.length() > 0 &&
    Int32::unsafe_to_char(text[0].to_int()) == bom_char {
    text[1:].to_owned()
  } else {
    text
  }
  // Auto-detect format by looking at the first non-whitespace char.
  let n = trimmed_text.length()
  let mut first_char : Char = ' '
  let mut probe = 0
  while probe < n {
    let c = Int32::unsafe_to_char(trimmed_text[probe].to_int())
    if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
      probe = probe + 1
      continue
    }
    first_char = c
    break
  }
  if first_char == '{' {
    parse_curated_json(trimmed_text)
  } else {
    parse_curated_txt(trimmed_text)
  }
}

///|
/// Parse `{"classes":["a","b"]}` JSON. Returns names with empty color.
fn parse_curated_json(text : String) -> Array[CuratedClass] {
  let out : Array[CuratedClass] = []
  let needle = "\"classes\""
  let n = text.length()
  let mut start : Int32 = -1
  let mut i = 0
  while i + needle.length() <= n {
    if text[i:i + needle.length()] == needle {
      start = i + needle.length()
      break
    }
    i = i + 1
  }
  if start < 0 {
    return out
  }
  // Find the first '['
  let mut j = start
  while j < n && text[j] != '[' {
    j = j + 1
  }
  if j >= n {
    return out
  }
  j = j + 1
  let buf = StringBuilder()
  let mut in_str = false
  let mut escape = false
  while j < n {
    let ch = text[j]
    if in_str {
      if escape {
        buf.write_char(Int32::unsafe_to_char(ch.to_int()))
        escape = false
      } else if ch == '\\' {
        escape = true
      } else if ch == '"' {
        in_str = false
        out.push((buf.to_string(), ""))
        buf.reset()
      } else {
        buf.write_char(Int32::unsafe_to_char(ch.to_int()))
      }
    } else if ch == '"' {
      in_str = true
    } else if ch == ']' {
      break
    }
    j = j + 1
  }
  out
}

///|
/// Parse `id|name|#RRGGBB` TXT (one entry per line). Skips blank lines
/// and lines starting with `#`. Tolerates missing/short color column.
fn parse_curated_txt(text : String) -> Array[CuratedClass] {
  let out : Array[CuratedClass] = []
  let n = text.length()
  let mut line_start = 0
  while line_start < n {
    // Find end of line
    let mut line_end = line_start
    while line_end < n && text[line_end] != '\n' {
      line_end = line_end + 1
    }
    // Trim trailing \r
    let mut trim_end = line_end
    if trim_end > line_start && text[trim_end - 1] == '\r' {
      trim_end = trim_end - 1
    }
    // Skip leading whitespace
    let mut s = line_start
    while s < trim_end && (text[s] == ' ' || text[s] == '\t') {
      s = s + 1
    }
    if s < trim_end && text[s] != '#' {
      // Split on '|'. Format is `id|name|#RRGGBB` so we skip the
      // first column (id) and take the second column as `name`.
      let mut p1 = s
      while p1 < trim_end && text[p1] != '|' {
        p1 = p1 + 1
      }
      let p1_end = if p1 < trim_end { p1 } else { trim_end }
      let mut p2 = if p1 < trim_end { p1 + 1 } else { p1 }
      while p2 < trim_end && text[p2] != '|' {
        p2 = p2 + 1
      }
      let p2_end = if p2 < trim_end { p2 } else { trim_end }
      let name = slice_trim(text, p1_end + 1, p2_end)
      let raw_color = if p2 < trim_end {
        slice_trim(text, p2 + 1, trim_end)
      } else {
        ""
      }
      if name.length() > 0 {
        out.push((name, normalize_color(raw_color)))
      }
    }
    if line_end >= n {
      break
    }
    line_start = line_end + 1
  }
  out
}

///|
/// Substring `text[s:e]` rendered as an owned String (no UTF-8 boundary
/// checks — caller is expected to slice on ASCII boundaries, e.g. on
/// `|` delimiters or line endings).
fn slice_trim(text : String, s : Int32, e : Int32) -> String {
  let mut a = s
  let mut b = e
  while a < b && (text[a] == ' ' || text[a] == '\t') {
    a = a + 1
  }
  while b > a && (text[b - 1] == ' ' || text[b - 1] == '\t') {
    b = b - 1
  }
  let buf = StringBuilder()
  let mut k = a
  while k < b {
    buf.write_char(Int32::unsafe_to_char(text[k].to_int()))
    k = k + 1
  }
  buf.to_string()
}

///|
/// Normalize a color string to `#RRGGBB`. Accepts:
///   - `#RRGGBB`          → unchanged
///   - `#AARRGGBB`        → drop alpha, return `#RRGGBB`
///   - `RRGGBB`           → return `#RRGGBB`
///   - anything else      → return "" (no color)
fn normalize_color(s : String) -> String {
  if s.length() == 0 {
    return ""
  }
  // Uppercase
  let upper = upper(s)
  if upper.length() == 7 && upper[0] == '#' {
    return upper
  }
  if upper.length() == 9 && upper[0] == '#' {
    // #AARRGGBB → #RRGGBB
    return "#" + upper[3:9].to_owned()
  }
  if upper.length() == 6 {
    return "#" + upper
  }
  ""
}

///|
/// Returns a count map of class-name -> frequency inside the given
/// (already BOM-stripped) label JSON text.
fn collect_classes_from_text(text : String) -> Map[String, Int32] {
  let counts : Map[String, Int32] = Map([])
  // Simple scan: find every `"type":"..."` occurrence. Avoids a full JSON
  // parse for speed — the on-disk schema is small.
  let needle = "\"type\""
  let mut i = 0
  let n = text.length()
  while i < n {
    if i + 6 <= n && text[i:i + 6] == needle {
      // skip past needle, whitespace, then `:`, then `"`, then capture name
      let mut j = i + 6
      while j < n && (text[j] == ' ' || text[j] == '\t') {
        j = j + 1
      }
      if j < n && text[j] == ':' {
        j = j + 1
      }
      while j < n && (text[j] == ' ' || text[j] == '\t') {
        j = j + 1
      }
      if j < n && text[j] == '"' {
        j = j + 1
        let start = j
        while j < n && text[j] != '"' {
          j = j + 1
        }
        if j < n {
          let name = text[start:j].to_owned()
          let prev = counts.get(name).unwrap_or(0)
          counts[name] = prev + 1
          i = j + 1
          continue
        }
      }
    }
    i = i + 1
  }
  counts
}

///| --- video ops (ffmpeg / ffprobe) ---

///|
#warnings("-unused_value")
async fn op_list_videos(req : ListVideosRequest) -> ListVideosReply {
  let exts = match req.extensions {
    Some(list) if list.length() > 0 => list
    _ => default_video_extensions
  }
  let names = @fs.readdir(req.path, include_hidden=false, sort=true)
  let videos : Array[VideoEntry] = []
  for name in names {
    if !is_video_ext(name, exts) {
      continue
    }
    let full = join_path(req.path, name)
    // size is best-effort; missing files just report 0.
    let data = @fs.read_binary(full) catch { _ => continue }
    let bytes = data
    videos.push({
      name,
      path: full,
      ext: ext_of(name),
      size_bytes: bytes.length(),
    })
  }
  { folder: req.path, videos, }
}

///|
/// Run ffprobe on a single video and parse a subset of the JSON output.
/// We only need: container duration, first video stream width/height/codec,
/// and a sensible fps.
///
/// The op never raises for a missing or broken ffprobe: it reports
/// `ok: false` plus a machine-readable `error` code, so the frontend can
/// tell "ffmpeg is not installed" apart from "this file is not a video".
#warnings("-unused_value")
async fn op_read_video_info(req : ReadVideoInfoRequest) -> ReadVideoInfoReply {
  let fail_with = fn(error : String, message : String) -> ReadVideoInfoReply {
    {
      path: req.path,
      duration_ms: 0,
      fps: 0.0,
      frame_count: 0,
      width: 0,
      height: 0,
      codec: "",
      ok: false,
      error,
      message,
    }
  }
  let ffprobe_path = match find_media_tool("ffprobe") {
    Some(p) => p
    None =>
      return fail_with("tool_not_found", media_tool_missing_message("ffprobe"))
  }
  let ffprobe = @process.run(
    ffprobe_path,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_streams",
      "-show_format",
      req.path,
    ],
    stdout=@process.Collect,
  ) catch {
    err =>
      return fail_with(
        "tool_failed",
        "could not run " + ffprobe_path + ": " + err.to_string(),
      )
  }
  let exit_code = ffprobe.exit_code
  let stdout_data = ffprobe.stdout_binary()
  let stdout = @utf8.decode(stdout_data) catch {
    err =>
      return fail_with(
        "tool_failed",
        "ffprobe output could not be decoded: " + @debug.to_string(err),
      )
  }
  if exit_code != 0 {
    return fail_with(
      "tool_failed",
      "ffprobe exited with code " + exit_code.to_string() + " for " + req.path,
    )
  }
  // Parse width / height / fps from the first video stream.
  let (vw, vh, vfps, vcodec) = parse_first_video_stream(stdout)
  // Parse container-level duration.
  let duration_s = parse_format_duration_seconds(stdout)
  let duration_ms = if duration_s > 0.0 {
    (duration_s * 1000.0).to_int()
  } else {
    0
  }
  let frame_count = if vfps > 0.0 && duration_s > 0.0 {
    let n = (vfps * duration_s).to_int()
    if n < 1 {
      1
    } else {
      n
    }
  } else {
    0
  }
  {
    path: req.path,
    duration_ms,
    fps: vfps,
    frame_count,
    width: vw,
    height: vh,
    codec: vcodec,
    ok: true,
    error: "",
    message: "",
  }
}

///|
/// Extract `(width, height, fps, codec)` from ffprobe JSON stdout. We do
/// a lightweight scan: find the first "streams" array entry with
/// `"codec_type":"video"`, then read the four fields we need. Numbers are
/// integers except fps (rational parsed as double).
fn parse_first_video_stream(json : String) -> (Int32, Int32, Double, String) {
  let mut w = 0
  let mut h = 0
  let mut fps = 0.0
  let mut codec = ""
  // Locate the first occurrence of "codec_type":"video".
  let pos_opt = find_key(json, 0, "codec_type")
  match pos_opt {
    None => (0, 0, 0.0, "")
    Some(idx) => {
      let (val_ok, val) = read_string_value(json, idx)
      if !val_ok || val != "video" {
        return (0, 0, 0.0, "")
      }
      let stream_start = idx
      let stream_end = match find_key(json, idx + 12, "codec_type") {
        Some(next) => next
        None => json.length()
      }
      let stream_block = json[stream_start:stream_end].to_owned()
      match find_number_in(stream_block, "width") {
        Some(v) => w = v
        None => ()
      }
      match find_number_in(stream_block, "height") {
        Some(v) => h = v
        None => ()
      }
      match find_quoted_string_value(stream_block, "codec_name") {
        Some(s) => codec = s
        None => ()
      }
      fps = find_fps_in(stream_block, "avg_frame_rate").unwrap_or(0.0)
      if fps <= 0.0 {
        fps = find_fps_in(stream_block, "r_frame_rate").unwrap_or(0.0)
      }
      (w, h, fps, codec)
    }
  }
}

///|
/// Read a JSON string value after a key (e.g. the "video" that comes
/// after `"codec_type":`). `key_open_idx` is the position of the opening
/// quote of the key. Returns (ok, value). The implementation walks
/// past the key + closing quote + colon + whitespace, then reads the
/// next quoted string. We return the bare value (no surrounding quotes).
fn read_string_value(json : String, key_open_idx : Int32) -> (Bool, String) {
  let n = json.length()
  // Skip past the key, the closing quote, optional whitespace, the
  // colon, and the optional whitespace before the value's quote.
  let mut i = key_open_idx + 1
  // Walk to the next quote (closing quote of the key).
  while i < n && json[i] != '"' {
    i = i + 1
  }
  if i >= n {
    return (false, "")
  }
  i = i + 1
  // Skip whitespace and colon.
  while i < n &&
        (
          json[i] == ' ' ||
          json[i] == '\t' ||
          json[i] == '\n' ||
          json[i] == '\r'
        ) {
    i = i + 1
  }
  if i >= n || json[i] != ':' {
    return (false, "")
  }
  i = i + 1
  while i < n &&
        (
          json[i] == ' ' ||
          json[i] == '\t' ||
          json[i] == '\n' ||
          json[i] == '\r'
        ) {
    i = i + 1
  }
  if i >= n || json[i] != '"' {
    return (false, "")
  }
  let start = i + 1
  let mut j = start
  while j < n && json[j] != '"' {
    j = j + 1
  }
  if j > n {
    return (false, "")
  }
  (true, json[start:j].to_owned())
}

///|
/// Read `"duration": "<seconds>"` from the format section. Returns 0.0
/// if missing or unparseable.
fn parse_format_duration_seconds(json : String) -> Double {
  match find_quoted_string_value(json, "duration") {
    Some(s) => parse_double_text(s)
    None => 0.0
  }
}

///|
/// Find `"needle"` (the quoted JSON key itself) starting from `from`,
/// returning the index of the opening quote. Returns None if not found.
fn find_key(s : String, from : Int32, needle : String) -> Int32? {
  let n = s.length()
  let needle_len = needle.length()
  let mut i = from
  while i + needle_len + 2 <= n {
    if s[i] == '"' {
      let mut ok = true
      for k in 0..<needle_len {
        if i + 1 + k >= n || s[i + 1 + k] != needle[k] {
          ok = false
          break
        }
      }
      if ok && s[i + 1 + needle_len] == '"' {
        return Some(i)
      }
    }
    i = i + 1
  }
  None
}

///|
/// Find `"key": "<value>"` and return `value` (without quotes).
fn find_quoted_string_value(s : String, key : String) -> String? {
  let n = s.length()
  let key_len = key.length()
  let mut i = 0
  while i + key_len + 4 <= n {
    if s[i] == '"' {
      let mut ok = true
      for k in 0..<key_len {
        if s[i + 1 + k] != key[k] {
          ok = false
          break
        }
      }
      if ok && s[i + 1 + key_len] == '"' {
        // Skip whitespace + colon + whitespace + opening quote.
        let mut j = i + 2 + key_len
        while j < n &&
              (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
          j = j + 1
        }
        if j < n && s[j] == ':' {
          j = j + 1
          while j < n &&
                (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
            j = j + 1
          }
          if j < n && s[j] == '"' {
            let start = j + 1
            let mut k = start
            while k < n && s[k] != '"' {
              k = k + 1
            }
            if k <= n {
              return Some(s[start:k].to_owned())
            }
          }
        }
      }
    }
    i = i + 1
  }
  None
}

///|
/// Find `"key": <number>` and parse it as Int.
fn find_number_in(s : String, key : String) -> Int32? {
  let n = s.length()
  let key_len = key.length()
  let mut i = 0
  while i + key_len + 4 <= n {
    if s[i] == '"' {
      let mut ok = true
      for k in 0..<key_len {
        if s[i + 1 + k] != key[k] {
          ok = false
          break
        }
      }
      if ok && s[i + 1 + key_len] == '"' {
        let mut j = i + 2 + key_len
        while j < n &&
              (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
          j = j + 1
        }
        if j < n && s[j] == ':' {
          j = j + 1
          while j < n &&
                (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
            j = j + 1
          }
          // Parse number.
          let start = j
          if j < n && s[j] == '-' {
            j = j + 1
          }
          let mut found_digit = false
          while j < n && s[j] >= '0' && s[j] <= '9' {
            j = j + 1
            found_digit = true
          }
          if found_digit {
            return Some(parse_int_range(s, start, j))
          }
        }
      }
    }
    i = i + 1
  }
  None
}

///|
/// Find `"key": "<num>/<den>"` and parse as double. Returns 0.0 on failure.
fn find_fps_in(s : String, key : String) -> Double? {
  let raw = match find_quoted_string_value(s, key) {
    Some(v) => v
    None => return None
  }
  // Split on '/'.
  let n = raw.length()
  let mut slash = -1
  for i in 0..<n {
    if raw[i] == '/' {
      slash = i
    }
  }
  if slash < 0 {
    return Some(parse_double_text(raw))
  }
  let num = parse_double_text(raw[:slash].to_owned())
  let den = parse_double_text(raw[slash + 1:].to_owned())
  if den == 0.0 {
    None
  } else {
    Some(num / den)
  }
}

///|
fn parse_int_range(s : String, start : Int32, end : Int32) -> Int32 {
  let mut result = 0
  let mut i = start
  while i < end {
    let c = s[i]
    if c < '0' || c > '9' {
      break
    }
    result = result * 10 + (c.to_int() - '0'.to_int())
    i = i + 1
  }
  result
}

///|
/// Parse a simple positive decimal directly from MoonBit characters.
fn parse_double_text(s : String) -> Double {
  let mut whole = 0.0
  let mut frac = 0.0
  let mut divisor = 1.0
  let mut in_frac = false
  let mut seen = false
  for c in s {
    if c == '.' {
      in_frac = true
      continue
    }
    if c < '0' || c > '9' {
      if seen {
        break
      } else {
        continue
      }
    }
    seen = true
    let d = (c.to_int() - '0'.to_int()).to_double()
    if in_frac {
      frac = frac * 10.0 + d
      divisor = divisor * 10.0
    } else {
      whole = whole * 10.0 + d
    }
  }
  if !seen {
    0.0
  } else {
    whole + frac / divisor
  }
}

///|
/// Cheap monotonically-increasing counter for unique temp-file names.
/// We used to shell out to PowerShell to get the current Unix time in
/// milliseconds, but MoonBit 0.4.43 doesn't ship a time package and
/// the PowerShell call was the only remaining `DateTimeOffset` use. A
/// monotonic counter is just as unique within a session and avoids
/// the process spawn.
let tmp_stamp_counter : @ref.Ref[Int32] = @ref.new(0)

///|
/// Mint a fresh temp-file stamp. Pure-MoonBit, no PowerShell.
fn next_tmp_stamp() -> Int32 {
  tmp_stamp_counter.val = tmp_stamp_counter.val + 1
  tmp_stamp_counter.val
}

///|
/// Extract a single frame as a base64-encoded JPEG via ffmpeg.
///
/// Like `op_read_video_info`, this op never raises for a missing or
/// broken ffmpeg: it reports `ok: false` with a machine-readable `error`
/// code so the frontend can show something actionable.
#warnings("-unused_value")
async fn op_read_video_frame(
  req : ReadVideoFrameRequest,
) -> ReadVideoFrameReply {
  let fail_with = fn(error : String, message : String) -> ReadVideoFrameReply {
    {
      path: req.path,
      frame: req.frame,
      base64: "",
      mime: "image/jpeg",
      width: 0,
      height: 0,
      ok: false,
      error,
      message,
    }
  }
  if req.frame < 0 {
    return fail_with("bad_request", "frame number must not be negative")
  }
  let ffmpeg_path = match find_media_tool("ffmpeg") {
    Some(p) => p
    None =>
      return fail_with("tool_not_found", media_tool_missing_message("ffmpeg"))
  }
  // Probe fps / duration so we can convert frame -> seconds without
  // assuming a constant rate. For MVP we approximate fps=25 when probe
  // fails — typical CCTV footage. The user can always pick a frame and
  // see what comes out.
  let info = op_read_video_info({ path: req.path, })
  let fps = if info.fps > 0.0 { info.fps } else { 25.0 }
  let sec = req.frame.to_double() / fps
  let tmp = video_frame_dir() + @path.sep.to_string() + next_video_frame_name()
  let q = match req.quality {
    Some(v) if v >= 1 && v <= 31 => v
    _ => 3
  }
  let ffmpeg = @process.run(
    ffmpeg_path,
    [
      "-loglevel",
      "error",
      "-ss",
      format_double(sec),
      "-i",
      req.path,
      "-frames:v",
      "1",
      "-q:v",
      q.to_string(),
      "-y",
      tmp,
    ],
    stdout=@process.Collect,
  ) catch {
    err =>
      return fail_with(
        "tool_failed",
        "could not run " + ffmpeg_path + ": " + err.to_string(),
      )
  }
  let code = ffmpeg.exit_code
  if code != 0 {
    // Best-effort cleanup.
    @fs.remove(tmp) catch {
      _ => ()
    }
    return fail_with(
      "tool_failed",
      "ffmpeg exited with code " + code.to_string() + " for " + req.path,
    )
  }
  let data = @fs.read_binary(tmp) catch {
    err => {
      @fs.remove(tmp) catch {
        _ => ()
      }
      return fail_with(
        "tool_failed",
        "could not read the extracted frame: " + err.to_string(),
      )
    }
  }
  let bytes = data
  let base64 = base64_encode(bytes)
  @fs.remove(tmp) catch {
    _ => ()
  }
  {
    path: req.path,
    frame: req.frame,
    base64,
    mime: "image/jpeg",
    width: info.width,
    height: info.height,
    ok: true,
    error: "",
    message: "",
  }
}

///|
/// Format a double as a short decimal string for ffmpeg `-ss`. We only
/// need millisecond precision (3 dp) for video frame seeks.
fn format_double(x : Double) -> String {
  // We don't have a generic formatter; do it manually.
  if x < 0.0 {
    return "-" + format_double(-x)
  }
  let whole = x.to_int()
  let frac_d = (x - whole.to_double()) * 1000.0
  let frac_i = if frac_d < 0.0 { 0 } else { frac_d.to_int() }
  // Strip trailing zeros from the fractional part to keep -ss compact.
  if frac_i == 0 {
    whole.to_string()
  } else if frac_i % 100 == 0 {
    whole.to_string() + "." + (frac_i / 100).to_string()
  } else if frac_i % 10 == 0 {
    whole.to_string() + "." + (frac_i / 10).to_string()
  } else {
    whole.to_string() + "." + frac_i.to_string()
  }
}

///| --- export helpers (VOC Pascal / YOLO TXT) ---

///|
/// Read image dimensions from a JPEG, PNG, or BMP header. Returns
/// `(0, 0)` for unsupported formats or on parse failure. Cheap: only
/// the first few KB are inspected, never the full file.
///
/// Exposed as `pub` for the root-level black-box test, which writes
/// a real 2×2 BMP and asserts the round-trip. Every internal call
/// site already had a path-relative (private) view of this function;
/// the public alias doesn't change the call signature.
pub async fn read_image_dims(path : String) -> (Int32, Int32) {
  if path == "" {
    return (0, 0)
  }
  let data = @fs.read_binary(path) catch { _ => return (0, 0) }
  let bytes = data
  if bytes.length() < 24 {
    return (0, 0)
  }
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, then IHDR chunk.
  // width: bytes[16..20], height: bytes[20..24] (big-endian).
  if bytes[0] == b'\x89' &&
    bytes[1] == b'P' &&
    bytes[2] == b'N' &&
    bytes[3] == b'G' {
    let w = (bytes[16].to_int() << 24) |
      (bytes[17].to_int() << 16) |
      (bytes[18].to_int() << 8) |
      bytes[19].to_int()
    let h = (bytes[20].to_int() << 24) |
      (bytes[21].to_int() << 16) |
      (bytes[22].to_int() << 8) |
      bytes[23].to_int()
    return (w, h)
  }
  // BMP file header is 14 bytes; the DIB header
  // (BITMAPINFOHEADER — what 99% of files use) is another 40
  // bytes. Width is at byte 18 and height at byte 22, both as
  // little-endian int32. We only handle the BMP3 / BITMAPINFOHEADER
  // variant — that's what every encoder and OS screenshot tool
  // writes, and what every library reads. (BITMAPV4HEADER /
  // BITMAPV5HEADER extend the DIB header with colour-space
  // metadata; the width/height are still at the same offset, so
  // we don't need to special-case them.) Height can be negative
  // for top-down DIBs; bndbox coordinates are pixel-space, so we
  // report the absolute value.
  if bytes[0] == b'B' && bytes[1] == b'M' && bytes.length() >= 54 {
    let w = bytes[18].to_int() |
      (bytes[19].to_int() << 8) |
      (bytes[20].to_int() << 16) |
      (bytes[21].to_int() << 24)
    let raw_h = bytes[22].to_int() |
      (bytes[23].to_int() << 8) |
      (bytes[24].to_int() << 16) |
      (bytes[25].to_int() << 24)
    let h = if raw_h < 0 { -raw_h } else { raw_h }
    return (w, h)
  }
  // JPEG: scan markers until we hit an SOFn. After the marker (1 byte)
  // + segment length (2 bytes), the next byte is sample precision, then
  // height (2 bytes), then width (2 bytes).
  if bytes[0] == b'\xFF' && bytes[1] == b'\xD8' {
    let n = bytes.length()
    let mut i = 2
    while i + 9 < n {
      // Skip non-marker padding bytes until we find a 0xFF marker.
      if bytes[i] != b'\xFF' {
        i = i + 1
        continue
      }
      // Skip duplicate 0xFF padding bytes (e.g. FF FF C0 -> seg at C0).
      while i < n && bytes[i] == b'\xFF' {
        i = i + 1
      }
      if i >= n {
        break
      }
      let marker = bytes[i].to_int()
      i = i + 1
      // Markers without payload (D8..D9, D0..D7 reset, 00/01 fill).
      if marker == 0xD8 ||
        marker == 0xD9 ||
        (marker >= 0xD0 && marker <= 0xD7) ||
        marker == 0x01 ||
        marker == 0x00 {
        continue
      }
      if i + 1 >= n {
        return (0, 0)
      }
      let seg_len = (bytes[i].to_int() << 8) | bytes[i + 1].to_int()
      // SOFn family: 0xC0..0xCF minus the DAC/dht-specific reserved
      // marks. C0/C1/C2/C3 are baseline/extended/progressive/lossless
      // and that's what most files in the wild use.
      let is_sof = marker == 0xC0 ||
        marker == 0xC1 ||
        marker == 0xC2 ||
        marker == 0xC3 ||
        (marker >= 0xC5 && marker <= 0xC7) ||
        (marker >= 0xC9 && marker <= 0xCB) ||
        (marker >= 0xCD && marker <= 0xCF)
      if is_sof && i + 7 < n {
        let h = (bytes[i + 3].to_int() << 8) | bytes[i + 4].to_int()
        let w = (bytes[i + 5].to_int() << 8) | bytes[i + 6].to_int()
        return (w, h)
      }
      if seg_len < 2 {
        return (0, 0)
      }
      i = i + seg_len
    }
  }
  (0, 0)
}

///|
/// --- shared label schema (parse / serialize, BOM-tolerant) ---
///
/// Single source of truth for the on-disk label JSON shape. The
/// frontend used to keep its own hand-rolled parser/serializer in
/// `frontend/src/label.js`; both are now expressed here so that any
/// future change to the schema is implemented once. Accepts both the
/// legacy `points: "x,y;x,y;..."` shape (CARS) and the modern
/// `points: [[x, y], ...]` shape, normalizes `shape` (inferring from
/// point count when missing), synthesizes missing `id`s, drops
/// annotations with empty `points`, and removes bindings that don't
/// reference real infos. UTF-8 BOMs are stripped on read.

///|
/// Global counter used to mint short unique ids when the on-disk
/// annotation is missing one.
let label_id_counter : @ref.Ref[Int32] = @ref.new(0)

///|
/// Mint a short identifier with the given prefix (`obj`, `b`, ...).
/// Not cryptographically random, but unique enough within a session.
fn gen_label_id(prefix : String) -> String {
  label_id_counter.val = label_id_counter.val + 1
  prefix + "_" + label_id_counter.val.to_string()
}

///|
/// Strip every leading UTF-8 BOM (`U+FEFF`).
///
/// One BOM is the common case, but Windows pipelines can stack two:
/// PowerShell 5.1's `Get-Content -Encoding UTF8` can return a string
/// that already starts with U+FEFF, and the native-command pipe then
/// prepends the `EF BB BF` preamble of `$OutputEncoding` on top of it.
/// A JSON parser rejects the second one, so stripping only the first
/// would still lose the request.
fn strip_bom(s : String) -> String {
  let mut i = 0
  while i < s.length() && s[i] == '\u{feff}' {
    i = i + 1
  }
  if i == 0 {
    s
  } else {
    String::unsafe_substring(s, start=i, end=s.length())
  }
}

///|
/// Pull a `String` field out of a JSON object map. Returns `""` when
/// the key is missing or the value isn't a string. Used by the schema
/// normalizer below.
fn json_get_string(obj : Map[String, Json], key : String) -> String {
  match obj.get(key) {
    Some(String(s)) => s
    _ => ""
  }
}

///|
/// Pull an `Int` from a JSON value, accepting either a JSON number or
/// a string of digits. Returns `None` when the value can't be parsed.
fn json_get_int(j : Json) -> Int32? {
  match j {
    Number(n, ..) => Some(n.to_int())
    String(s) =>
      // `@string.parse_int` raises a string-typed error on bad input.
      // Use a sentinel pattern: the actual value is then masked off in
      // the result. For label files only small non-negative integers
      // are ever expected, so the `-1` sentinel can't collide.
      if s == "" {
        None
      } else {
        let parsed = @string.parse_int(s) catch { _ => -1 }
        if parsed < 0 {
          None
        } else {
          Some(parsed)
        }
      }
    _ => None
  }
}

///|
/// Read a list of `[[x, y], ...]` points out of a JSON value. Handles
/// both the modern shape `[[x, y], ...]` and the legacy shape
/// `"x,y;x,y;..."` (a single string of pairs separated by `;`).
fn json_get_points(j : Json) -> Array[Array[Double]] {
  let out : Array[Array[Double]] = []
  match j {
    Array(_) => {
      // Re-encode the JSON array to a string and reuse the existing
      // hand-rolled scanner. The array path is only a few hundred
      // bytes per file so the round-trip cost is negligible.
      let txt = j.stringify()
      let parsed = parse_points_array(txt, 0)
      for p in parsed {
        out.push([p.0, p.1])
      }
      out
    }
    String(s) => {
      let parsed = parse_points_string(s)
      for p in parsed {
        out.push([p.0, p.1])
      }
      out
    }
    _ => out
  }
}

///|
/// Encode a list of points as the modern `[[x, y], ...]` JSON array.
fn points_to_json(pts : Array[Array[Double]]) -> Json {
  let arr : Array[Json] = []
  for p in pts {
    arr.push(Json::array([Json::number(p[0]), Json::number(p[1])]))
  }
  Json::array(arr)
}

///|
/// Infer the shape name from a point count, matching the C# reference
/// tool's behaviour: 1 point = keypoint, 2 points = rect, otherwise
/// polygon.
fn infer_shape_from_points(pts : Array[Array[Double]]) -> String {
  match pts.length() {
    0 => "polygon"
    1 => "keypoint"
    2 => "rect"
    _ => "polygon"
  }
}

///|
/// Normalize a list of annotation entries. Mints missing ids, infers a
/// missing `shape` from the point count, defaults a missing `type`, and
/// drops entries that carry no usable points. Returns the normalized
/// entries plus the set of ids they define — the id set is what the
/// binding pass validates against.
fn normalize_info_entries(
  raw_infos : Array[Json],
) -> (Array[Json], Map[String, Bool]) {
  let info_ids : Map[String, Bool] = Map([])
  let infos_out : Array[Json] = []
  for entry in raw_infos {
    let obj : Map[String, Json] = match entry {
      Object(m) => m
      _ => continue
    }
    let pts = json_get_points(obj.get("points").unwrap_or(Json::null()))
    if pts.length() == 0 {
      continue
    }
    let id = json_get_string(obj, "id")
    let id = if id == "" { gen_label_id("obj") } else { id }
    let shape = json_get_string(obj, "shape")
    let shape = if shape == "" { infer_shape_from_points(pts) } else { shape }
    let ann_type = json_get_string(obj, "type")
    let ann_type = if ann_type == "" { "object" } else { ann_type }
    info_ids.set(id, true)
    infos_out.push(
      Json::object(
        Map::from_array([
          ("id", Json::string(id)),
          ("shape", Json::string(shape)),
          ("type", Json::string(ann_type)),
          ("points", points_to_json(pts)),
        ]),
      ),
    )
  }
  (infos_out, info_ids)
}

///|
/// Normalize a list of binding entries. A binding is kept only when it
/// names two distinct objects that both exist in `info_ids` — a binding
/// whose endpoints live in a *different* annotation set is dangling and
/// is dropped, which is what keeps per-frame sets self-consistent.
fn normalize_binding_entries(
  raw_bindings : Array[Json],
  info_ids : Map[String, Bool],
) -> Array[Json] {
  let bindings_out : Array[Json] = []
  for entry in raw_bindings {
    let obj : Map[String, Json] = match entry {
      Object(m) => m
      _ => continue
    }
    let from = json_get_string(obj, "from")
    let to = json_get_string(obj, "to")
    if from == "" || to == "" || from == to {
      continue
    }
    if !info_ids.contains(from) || !info_ids.contains(to) {
      continue
    }
    let id = json_get_string(obj, "id")
    let id = if id == "" { gen_label_id("b") } else { id }
    let btype = json_get_string(obj, "type")
    let btype = if btype == "" { "same_group" } else { btype }
    bindings_out.push(
      Json::object(
        Map::from_array([
          ("id", Json::string(id)),
          ("from", Json::string(from)),
          ("to", Json::string(to)),
          ("type", Json::string(btype)),
        ]),
      ),
    )
  }
  bindings_out
}

///|
/// Normalize a list of frame numbers. Accepts numbers (modern) or
/// comma-separated strings (legacy "1,2,3"). De-dups and sorts ascending.
fn normalize_frame_list(raw_frames : Array[Json]) -> Array[Int32] {
  let frames_set : Map[String, Bool] = Map([])
  let frames_acc : Array[Int32] = []
  for entry in raw_frames {
    match json_get_int(entry) {
      Some(n) =>
        if n >= 0 {
          let key = n.to_string()
          if !frames_set.contains(key) {
            frames_set.set(key, true)
            frames_acc.push(n)
          }
        }
      None => ()
    }
  }
  frames_acc.sort()
  frames_acc
}

///|
/// Render a normalized frame-number list as a JSON array.
fn frames_to_json(frames : Array[Int32]) -> Array[Json] {
  let out : Array[Json] = []
  for n in frames {
    out.push(Json::number(n.to_double()))
  }
  out
}

///|
/// Build a normalized label JSON object from a raw parsed `Json` value.
/// `fallback_img_name` is used when the raw object has no `img_name`.
fn normalize_label_json(raw : Json, fallback_img_name : String) -> Json {
  let members : Map[String, Json] = match raw {
    Object(m) => m
    _ => Map([])
  }
  let img_name = match members.get("img_name") {
    Some(String(s)) => s
    _ => fallback_img_name
  }
  let raw_infos : Array[Json] = match members.get("infos") {
    Some(Array(a)) => a
    _ => []
  }
  let raw_bindings : Array[Json] = match members.get("bindings") {
    Some(Array(a)) => a
    _ => []
  }
  let raw_frames : Array[Json] = match members.get("frames") {
    Some(Array(a)) => a
    _ => []
  }
  // First pass: normalize infos and collect their ids for binding
  // validation in the second pass below.
  let (infos_out, info_ids) = normalize_info_entries(raw_infos)
  // Second pass: bindings must reference real infos on both sides.
  let bindings_out = normalize_binding_entries(raw_bindings, info_ids)
  let frames_out = frames_to_json(normalize_frame_list(raw_frames))
  // Per-frame annotation sets. Each entry carries its own `infos` /
  // `bindings`, so a frame's objects never leak into another frame's.
  // The entries are normalized independently — a binding inside one set
  // is validated against that set's infos only.
  let raw_frame_labels : Array[Json] = match members.get("frame_labels") {
    Some(Array(a)) => a
    _ => []
  }
  let frame_labels_out : Array[Json] = []
  for entry in raw_frame_labels {
    let obj : Map[String, Json] = match entry {
      Object(o) => o
      _ => continue
    }
    let set_infos_raw : Array[Json] = match obj.get("infos") {
      Some(Array(a)) => a
      _ => []
    }
    let set_bindings_raw : Array[Json] = match obj.get("bindings") {
      Some(Array(a)) => a
      _ => []
    }
    let set_frames_raw : Array[Json] = match obj.get("frames") {
      Some(Array(a)) => a
      _ => []
    }
    let (set_infos, set_ids) = normalize_info_entries(set_infos_raw)
    let set_bindings = normalize_binding_entries(set_bindings_raw, set_ids)
    let set_frames = frames_to_json(normalize_frame_list(set_frames_raw))
    frame_labels_out.push(
      Json::object(
        Map::from_array([
          ("frames", Json::array(set_frames)),
          ("infos", Json::array(set_infos)),
          ("bindings", Json::array(set_bindings)),
        ]),
      ),
    )
  }
  // Assemble the final object. `frames` is omitted entirely when empty
  // so image-mode label files stay byte-identical to pre-video saves.
  let out_members : Map[String, Json] = Map::from_array([
    ("img_name", Json::string(img_name)),
    ("infos", Json::array(infos_out)),
    ("bindings", Json::array(bindings_out)),
  ])
  if frames_out.length() > 0 {
    out_members.set("frames", Json::array(frames_out))
  }
  if frame_labels_out.length() > 0 {
    out_members.set("frame_labels", Json::array(frame_labels_out))
  }
  Json::object(out_members)
}

///|
/// Parse a label JSON text and return a normalized, modern-schema JSON
/// text. Accepts both legacy (`points: "x,y;..."`) and modern
/// (`points: [[x, y], ...]`) shapes. Returns `(label_text, "")` on
/// success and raises the underlying parser error on failure so the
/// op layer can convert it to a structured reply.
pub fn parse_label_text(
  text : String,
  fallback_img_name : String,
) -> (String, String) raise {
  let stripped = strip_bom(text)
  let raw = @json.parse(stripped)
  let normalized = normalize_label_json(raw, fallback_img_name)
  (normalized.stringify(), "")
}

///|
/// Re-serialize a label JSON text to the modern schema. Frontend
/// `serializeLabel()` was the previous owner of this logic; now the
/// IPC layer round-trips through the same normalizer. Always writes
/// `id`, `shape`, and `points` as nested arrays; rounds pixel
/// coordinates to integers; `frames` is included only when non-empty.
/// Raises the underlying parser error on failure.
pub fn serialize_label_text(text : String) -> (String, String) raise {
  let stripped = strip_bom(text)
  let raw = @json.parse(stripped)
  let normalized = normalize_label_json(raw, "")
  // Round all coordinates to integers to match the on-disk convention
  // and avoid the editor accumulating floating-point drift across
  // saves. We walk the `infos[*].points[*]` arrays we just built.
  let out = match normalized {
    Object(m) => {
      let infos : Array[Json] = match m.get("infos") {
        Some(Array(a)) => a
        _ => []
      }
      let new_infos : Array[Json] = []
      for entry in infos {
        let info_obj : Map[String, Json] = match entry {
          Object(o) => o
          _ => {
            new_infos.push(entry)
            continue
          }
        }
        let points : Array[Json] = match info_obj.get("points") {
          Some(Array(a)) => a
          _ => {
            new_infos.push(entry)
            continue
          }
        }
        let new_points : Array[Json] = []
        for p in points {
          match p {
            Array(coords) => {
              let rounded : Array[Json] = []
              for c in coords {
                match c {
                  Number(n, ..) => rounded.push(Json::number(n.round()))
                  _ => rounded.push(c)
                }
              }
              new_points.push(Json::array(rounded))
            }
            _ => new_points.push(p)
          }
        }
        info_obj.set("points", Json::array(new_points))
        new_infos.push(Json::object(info_obj))
      }
      m.set("infos", Json::array(new_infos))
      Json::object(m)
    }
    _ => normalized
  }
  (out.stringify(), "")
}

///|
/// Look for `"key": <value>` in a JSON text, scanning only after
/// offset `from`. Returns the index of the value's first byte (right
/// after `:` and any whitespace) or `-1` if not found. Hand-rolled to
/// stay consistent with the other light parsers in this file.
fn find_value_after_key(s : String, from : Int32, key : String) -> Int32 {
  let n = s.length()
  let key_len = key.length()
  let mut i = from
  while i + key_len + 4 <= n {
    if s[i] == '"' {
      let mut ok = true
      let mut k = 0
      while k < key_len {
        if s[i + 1 + k] != key[k] {
          ok = false
          break
        }
        k = k + 1
      }
      if ok && s[i + 1 + key_len] == '"' {
        let mut j = i + 2 + key_len
        while j < n &&
              (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
          j = j + 1
        }
        if j < n && s[j] == ':' {
          j = j + 1
          while j < n &&
                (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
            j = j + 1
          }
          return j
        }
      }
    }
    i = i + 1
  }
  -1
}

///|
/// Read a JSON string literal starting at `s[idx]` (which must be `"`).
/// Returns the parsed string (without surrounding quotes) and advances
/// `idx` past the closing quote. Supports `\"`, `\\`, `\/`, `\n`, `\r`,
/// `\t`, `\b`, `\f`, `\uXXXX` — more than we need for label JSON but
/// cheap to include.
fn read_json_string(s : String, idx : Int32) -> (String, Int32)? {
  let n = s.length()
  if idx >= n || s[idx] != '"' {
    return None
  }
  let mut j = idx + 1
  let buf = StringBuilder()
  while j < n {
    let c = s[j]
    if c == '\\' {
      if j + 1 >= n {
        return None
      }
      let e = Int32::unsafe_to_char(s[j + 1].to_int())
      if e == '"' {
        buf.write_char('"')
      } else if e == '\\' {
        buf.write_char('\\')
      } else if e == '/' {
        buf.write_char('/')
      } else if e == 'n' {
        buf.write_char('\n')
      } else if e == 'r' {
        buf.write_char('\r')
      } else if e == 't' {
        buf.write_char('\t')
      } else if e == 'b' {
        buf.write_char('\b')
      } else if e == 'f' {
        buf.write_char('\u000C')
      } else if e == 'u' {
        // \uXXXX — keep the literal escape so the caller doesn't see
        // a charset-converted char. Our annotations don't use any.
        buf.write_string("\\u")
      } else {
        buf.write_char(e)
      }
      j = j + 2
      continue
    }
    if c == '"' {
      return Some((buf.to_string(), j + 1))
    }
    buf.write_char(Int32::unsafe_to_char(c.to_int()))
    j = j + 1
  }
  None
}

///|
/// Parse one entry from the `infos` array starting at `s[idx]`
/// (which must be `{`). Returns the parsed annotation and the index
/// right after the closing `}`. Returns `None` if the entry is not
/// a recognizable object — caller skips it.
fn parse_one_info(s : String, idx : Int32) -> (ExportAnn, Int32)? {
  let n = s.length()
  if idx >= n || s[idx] != '{' {
    return None
  }
  // Find the matching '}'. Naive but cheap — labels don't have nested
  // braces inside `infos` entries except potentially in `"shape"` keys
  // which are just strings. Strings can't contain unescaped `"`, so a
  // state-aware scan is enough.
  let mut depth = 0
  let mut j = idx
  let mut in_str = false
  let mut escape = false
  while j < n {
    let c = s[j]
    if in_str {
      if escape {
        escape = false
      } else if c == '\\' {
        escape = true
      } else if c == '"' {
        in_str = false
      }
      j = j + 1
      continue
    }
    if c == '"' {
      in_str = true
      j = j + 1
      continue
    }
    if c == '{' {
      depth = depth + 1
    } else if c == '}' {
      depth = depth - 1
      if depth == 0 {
        break
      }
    }
    j = j + 1
  }
  if depth != 0 {
    return None
  }
  let entry_end = j
  let entry_text = s[idx:entry_end + 1].to_owned()
  // Extract `type`, `shape`, `points` from the entry text.
  let type_pos = find_value_after_key(entry_text, 0, "type")
  let shape_pos = find_value_after_key(entry_text, 0, "shape")
  let points_pos = find_value_after_key(entry_text, 0, "points")
  let type_str : String = match type_pos {
    -1 => ""
    p =>
      match read_json_string(entry_text, p) {
        Some((v, _)) => v
        None => ""
      }
  }
  if type_str.length() == 0 {
    return None
  }
  let shape_str : String = match shape_pos {
    -1 => ""
    p =>
      match read_json_string(entry_text, p) {
        Some((v, _)) => v
        None => ""
      }
  }
  // `points` is either a string `"x,y;x,y;..."` or an array
  // `[[x,y],[x,y],...]`. We look at the first non-whitespace byte
  // right after `:` to decide.
  let pts = match points_pos {
    -1 => []
    p => {
      let mut k = p
      while k < entry_text.length() &&
            (
              entry_text[k] == ' ' ||
              entry_text[k] == '\t' ||
              entry_text[k] == '\n' ||
              entry_text[k] == '\r'
            ) {
        k = k + 1
      }
      if k < entry_text.length() && entry_text[k] == '"' {
        // string form
        match read_json_string(entry_text, k) {
          Some((v, _)) => parse_points_string(v)
          None => []
        }
      } else if k < entry_text.length() && entry_text[k] == '[' {
        // array form — but it may be a string `[[x,y],...]` literally
        // rather than a real nested array. Re-serialise by JSON-style
        // scan: count brackets, find each [x,y] sub-array.
        parse_points_array(entry_text, k)
      } else {
        []
      }
    }
  }
  if pts.length() == 0 {
    return None
  }
  let resolved_shape = if shape_str.length() > 0 {
    shape_str
  } else if pts.length() == 1 {
    "keypoint"
  } else if pts.length() == 2 {
    "rect"
  } else {
    "polygon"
  }
  Some(
    ({ shape: resolved_shape, type_: type_str, points: pts, }, entry_end + 1),
  )
}

///|
/// Parse `"x,y;x,y;..."` -> array of `(x, y)` doubles. Mirrors the
/// legacy wire format used by the older C# tool.
fn parse_points_string(s : String) -> Array[(Double, Double)] {
  let out : Array[(Double, Double)] = []
  let n = s.length()
  let mut i = 0
  while i < n {
    let mut j = i
    while j < n && s[j] != ';' {
      j = j + 1
    }
    let mut k = i
    while k < j && s[k] != ',' {
      k = k + 1
    }
    if k < j {
      let xs = s[i:k].to_owned()
      let ys = s[k + 1:j].to_owned()
      let x = parse_double_text(xs)
      let y = parse_double_text(ys)
      out.push((x, y))
    }
    if j >= n {
      break
    }
    i = j + 1
  }
  out
}

///|
/// Parse `[[x,y],[x,y],...]` starting at the opening `[`. We balance
/// brackets and skip string contents. Each inner `[...]` becomes one
/// `(x, y)` point.
fn parse_points_array(s : String, start : Int32) -> Array[(Double, Double)] {
  let out : Array[(Double, Double)] = []
  let n = s.length()
  if start >= n || s[start] != '[' {
    return out
  }
  // Skip the outer `[`. Then we look for every inner `[` pair until
  // the matching outer `]`.
  let mut i = start + 1
  while i < n && s[i] != ']' {
    // Skip whitespace + commas between entries.
    while i < n &&
          (
            s[i] == ' ' ||
            s[i] == '\t' ||
            s[i] == '\n' ||
            s[i] == ',' ||
            s[i] == '\r'
          ) {
      i = i + 1
    }
    if i >= n || s[i] == ']' {
      break
    }
    // Expect inner `[`.
    if s[i] != '[' {
      // Unexpected token — skip to next comma or close.
      while i < n && s[i] != ',' && s[i] != ']' {
        i = i + 1
      }
      continue
    }
    // Walk to matching `]` for this inner array, skipping string contents.
    let entry_start = i + 1
    let mut j = i + 1
    let mut depth = 1
    let mut in_str = false
    let mut escape = false
    while j < n && depth > 0 {
      let cj = s[j]
      if in_str {
        if escape {
          escape = false
        } else if cj == '\\' {
          escape = true
        } else if cj == '"' {
          in_str = false
        }
        j = j + 1
        continue
      }
      if cj == '"' {
        in_str = true
        j = j + 1
        continue
      }
      if cj == '[' {
        depth = depth + 1
      } else if cj == ']' {
        depth = depth - 1
        if depth == 0 {
          break
        }
      }
      j = j + 1
    }
    if depth != 0 {
      // Unbalanced — bail out.
      return out
    }
    // Extract content between entry_start and j (exclusive).
    let inner = s[entry_start:j].to_owned()
    // Trim leading/trailing whitespace.
    let mut a = 0
    let mut b = inner.length()
    while a < b && (inner[a] == ' ' || inner[a] == '\t') {
      a = a + 1
    }
    while b > a && (inner[b - 1] == ' ' || inner[b - 1] == '\t') {
      b = b - 1
    }
    // Split at first comma.
    let mut k = a
    while k < b && inner[k] != ',' {
      k = k + 1
    }
    if k < b {
      let xs = inner[a:k].to_owned()
      let ys = inner[k + 1:b].to_owned()
      let xv = parse_double_text(xs)
      let yv = parse_double_text(ys)
      out.push((xv, yv))
    }
    i = j + 1
  }
  out
}

///|
/// Parse the `infos` array of a label JSON file. Returns normalised
/// `(shape, type, points)` triples — empty on any structural error so
/// a single bad label can't kill an export run.
fn parse_export_anns(text : String) -> Array[ExportAnn] {
  let out : Array[ExportAnn] = []
  // Strip UTF-8 BOM if present.
  let trimmed = if text.length() > 0 &&
    Int32::unsafe_to_char(text[0].to_int()) == bom_char {
    text[1:].to_owned()
  } else {
    text
  }
  let infos_pos = find_value_after_key(trimmed, 0, "infos")
  if infos_pos < 0 {
    return out
  }
  // infos must be an array — find the matching '['.
  let mut j = infos_pos
  while j < trimmed.length() && trimmed[j] != '[' {
    j = j + 1
  }
  if j >= trimmed.length() {
    return out
  }
  // Walk past the '[' looking for each '{'.
  let mut i = j + 1
  let n = trimmed.length()
  while i < n {
    let c = trimmed[i]
    if c == ']' {
      break
    }
    if c == '{' {
      match parse_one_info(trimmed, i) {
        Some((ann, next_i)) => {
          out.push(ann)
          i = next_i
          continue
        }
        None => i = i + 1
      }
    } else {
      i = i + 1
    }
  }
  out
}

///|
/// Compute the axis-aligned bbox `(xmin, ymin, xmax, ymax)` of a
/// polygon's points. Coordinates are returned as `Double` so they can
/// be either rounded to int or normalized to 0..1 by the caller.
fn polygon_bbox(
  pts : Array[(Double, Double)],
) -> (Double, Double, Double, Double) {
  let mut xmin : Double = 1.0e18
  let mut ymin : Double = 1.0e18
  let mut xmax : Double = -1.0e18
  let mut ymax : Double = -1.0e18
  for p in pts {
    let (x, y) = p
    if x < xmin {
      xmin = x
    }
    if x > xmax {
      xmax = x
    }
    if y < ymin {
      ymin = y
    }
    if y > ymax {
      ymax = y
    }
  }
  (xmin, ymin, xmax, ymax)
}

///|
/// XML-escape a string so it's safe to embed inside an element body
/// or attribute value. We don't bother with `<![CDATA[…]]>` blocks —
/// the C# reference uses plain `&lt; &gt; &amp; &quot; &apos;`
/// escapes and that round-trips with every parser we care about.
fn xml_escape(s : String) -> String {
  let buf = StringBuilder()
  for c in s {
    if c == '<' {
      buf.write_string("&lt;")
    } else if c == '>' {
      buf.write_string("&gt;")
    } else if c == '&' {
      buf.write_string("&amp;")
    } else if c == '"' {
      buf.write_string("&quot;")
    } else if c == '\'' {
      buf.write_string("&apos;")
    } else {
      buf.write_char(c)
    }
  }
  buf.to_string()
}

///|
/// Round a positive double to the nearest integer (half-up).
fn round_half_up(x : Double) -> Int32 {
  let whole = x.to_int()
  let frac = x - whole.to_double()
  if frac >= 0.5 {
    whole + 1
  } else {
    whole
  }
}

///|
/// Build the body of a Pascal VOC `.xml` file for one image. `width`
/// and `height` are the image dimensions in pixels; each `info` is
/// rendered as `<object><name>...</name><bndbox>...</bndbox></object>`.
/// Keypoints are skipped (their 1-point bbox would be 0×0 and confuse
/// every VOC loader).
fn voc_xml_for(
  folder : String,
  filename : String,
  width : Int32,
  height : Int32,
  anns : Array[ExportAnn],
) -> String {
  let buf = StringBuilder()
  buf.write_string("<annotation>\n")
  buf.write_string("  <folder>")
  buf.write_string(xml_escape(folder))
  buf.write_string("</folder>\n   <filename>")
  buf.write_string(xml_escape(filename))
  buf.write_string("</filename>\n")

  buf.write_string(
    "  <source>\n    <database>MoonBitLabeler</database>\n  </source>\n",
  )
  buf.write_string("  <size>\n    <width>")
  buf.write_string(width.to_string())
  buf.write_string("</width>\n    <height>")
  buf.write_string(height.to_string())
  buf.write_string("</height>\n    <depth>3</depth>\n  </size>\n")
  buf.write_string("  <segmented>0</segmented>\n")
  for info in anns {
    if info.shape == "keypoint" {
      continue
    }
    let (xmin, ymin, xmax, ymax) = polygon_bbox(info.points)
    let xn = if xmin < 0.0 {
      0.0
    } else if xmin > 99999.0 {
      99999.0
    } else {
      xmin
    }
    let yn = if ymin < 0.0 {
      0.0
    } else if ymin > 99999.0 {
      99999.0
    } else {
      ymin
    }
    let xx = if xmax < 0.0 {
      0.0
    } else if xmax > 99999.0 {
      99999.0
    } else {
      xmax
    }
    let yx = if ymax < 0.0 {
      0.0
    } else if ymax > 99999.0 {
      99999.0
    } else {
      ymax
    }
    buf.write_string("  <object>\n    <name>")
    buf.write_string(xml_escape(info.type_))
    buf.write_string("</name>\n    <pose>Unspecified</pose>\n")
    buf.write_string("    <truncated>0</truncated>\n")
    buf.write_string("    <difficult>0</difficult>\n")
    buf.write_string("    <bndbox>\n      <xmin>")
    buf.write_string(round_half_up(xn).to_string())
    buf.write_string("</xmin>\n      <ymin>")
    buf.write_string(round_half_up(yn).to_string())
    buf.write_string("</ymin>\n      <xmax>")
    buf.write_string(round_half_up(xx).to_string())
    buf.write_string("</xmax>\n      <ymax>")
    buf.write_string(round_half_up(yx).to_string())
    buf.write_string("</ymax>\n    </bndbox>\n  </object>\n")
  }
  buf.write_string("</annotation>\n")
  buf.to_string()
}

///|
/// Build the body of one YOLO `.txt` file. Each annotation becomes a
/// single line: `<class_id> <cx> <cy> <w> <h>` with each coordinate
/// normalised to `[0, 1]` against the image dimensions. Empty output
/// when the image has no qualifying boxes (a YOLO convention).
fn yolo_txt_for(
  class_ids : Map[String, Int32],
  anns : Array[ExportAnn],
  width : Int32,
  height : Int32,
) -> String {
  if width <= 0 || height <= 0 {
    return ""
  }
  let buf = StringBuilder()
  let w = width.to_double()
  let h = height.to_double()
  for info in anns {
    if info.shape == "keypoint" {
      continue
    }
    let cid = match class_ids.get(info.type_) {
      Some(v) => v
      None => continue
    }
    let (xmin, ymin, xmax, ymax) = polygon_bbox(info.points)
    let bw = xmax - xmin
    let bh = ymax - ymin
    if bw <= 0.0 || bh <= 0.0 {
      continue
    }
    let cx = (xmin + xmax) / 2.0 / w
    let cy = (ymin + ymax) / 2.0 / h
    let nw = bw / w
    let nh = bh / h
    buf.write_string(cid.to_string())
    buf.write_char(' ')
    buf.write_string(format_yolo_coord(cx))
    buf.write_char(' ')
    buf.write_string(format_yolo_coord(cy))
    buf.write_char(' ')
    buf.write_string(format_yolo_coord(nw))
    buf.write_char(' ')
    buf.write_string(format_yolo_coord(nh))
    buf.write_char('\n')
  }
  buf.to_string()
}

///|
/// Format a YOLO normalised coordinate with 6 fractional digits —
/// enough resolution for sub-pixel boxes without bloating the file.
fn format_yolo_coord(x : Double) -> String {
  if x < 0.0 {
    return "0.000000"
  }
  if x > 1.0 {
    return "1.000000"
  }
  let whole = x.to_int()
  let frac_d = (x - whole.to_double()) * 1_000_000.0
  let frac_i = if frac_d < 0.0 { 0 } else { frac_d.to_int() }
  pad_left_zeros(whole.to_string(), frac_i, 6)
}

///|
/// Combine an integer part and a 6-digit fractional part into a YOLO
/// coordinate. The frac must already be in `[0, 999_999]`; we left-
/// pad it to the requested width.
fn pad_left_zeros(whole : String, frac : Int32, width : Int32) -> String {
  let frac_str = frac.to_string()
  let n = width - frac_str.length()
  let mut padded = frac_str
  if n > 0 {
    let mut k = 0
    let buf = StringBuilder()
    while k < n {
      buf.write_char('0')
      k = k + 1
    }
    padded = buf.to_string() + frac_str
  }
  whole + "." + padded
}

///| --- export ops ---

///|
/// Look up the matching image filename (with extension) for a stem in
/// `image_dir`. Returns "" if no candidate is found. The image may
/// have any extension recognised by `default_image_extensions`; the
/// search is case-insensitive on the extension.
async fn find_image_filename(image_dir : String, stem : String) -> String {
  let names = @fs.readdir(image_dir, include_hidden=false, sort=false) catch {
    _ => []
  }
  for n in names {
    let lname = lower(n)
    if !is_image_ext(lname, default_image_extensions) {
      continue
    }
    let (s, _) = split_stem_ext(n)
    if s == stem {
      return n
    }
  }
  ""
}

///|
/// Add `value` to `classes_ordered` if not already present (compare
/// strings; helper used by both export drivers).
fn dedup_push(classes_ordered : Array[String], value : String) -> Unit {
  let mut has = false
  for c in classes_ordered {
    if c == value {
      has = true
      break
    }
  }
  if !has {
    classes_ordered.push(value)
  }
}

///|
/// Write a string to `path` via direct MoonBit `@fs.write_file` (UTF-8
/// encoded). Returns `true` on success, `false` on any fs error.
async fn write_text_or_log(path : String, content : String) -> Bool {
  @fs.write_text(path, content, create_mode=@fs.CreateOrTruncate) catch {
    _ => return false
  }
  true
}

///|
/// Driver: walk image/label pairs and write one Pascal VOC `.xml`
/// per labelled image into `dest_folder`.
async fn export_voc_internal(
  image_dir : String,
  label_dir : String,
  dest_folder : String,
) -> ExportReply {
  ensure_dir(dest_folder) catch {
    e =>
      fail(
        "export_voc_folder: cannot create dest folder '" +
        dest_folder +
        "': " +
        e.to_string(),
      )
  }
  let names = @fs.readdir(label_dir, include_hidden=false, sort=true) catch {
    _ => []
  }
  let pairs : Array[(String, String)] = []
  for name in names {
    let lname = lower(name)
    if !lname.has_suffix(".json") {
      continue
    }
    let (stem, _) = split_stem_ext(name)
    if stem.length() == 0 {
      continue
    }
    let img = find_image_filename(image_dir, stem)
    if img == "" {
      continue
    }
    pairs.push((stem, join_path(label_dir, name)))
  }
  let mut exported = 0
  let mut skipped = 0
  let classes_ordered : Array[String] = []
  for pair in pairs {
    let (stem, label_path) = pair
    let img_filename = find_image_filename(image_dir, stem)
    if img_filename == "" {
      skipped = skipped + 1
      continue
    }
    let data = @fs.read_binary(label_path) catch {
      _ => {
        skipped = skipped + 1
        continue
      }
    }
    let text = @utf8.decode(data) catch {
      _ => {
        skipped = skipped + 1
        continue
      }
    }
    let anns = parse_export_anns(text)
    if anns.length() == 0 {
      // Parser returned nothing (structural error, empty infos, or
      // all entries filtered out by normalize). Treat as skip — the
      // frontend surfaces skipped_count so the user notices.
      skipped = skipped + 1
      continue
    }
    let (w, h) = read_image_dims(join_path(image_dir, img_filename))
    if w <= 0 || h <= 0 {
      // We can't emit a meaningful `<size>` element with width=0
      // height=0 (every VOC loader treats that as corrupt). Match
      // the YOLO driver's behaviour and skip — counted in
      // skipped_count so the user can see something was dropped.
      skipped = skipped + 1
      continue
    }
    for a in anns {
      dedup_push(classes_ordered, a.type_)
    }
    let folder_leaf = last_path_component(image_dir)
    let xml = voc_xml_for(folder_leaf, img_filename, w, h, anns)
    let out_path = join_path(dest_folder, stem + ".xml")
    if write_text_or_log(out_path, xml) {
      exported = exported + 1
    } else {
      skipped = skipped + 1
    }
  }
  {
    dest_folder,
    exported_count: exported,
    skipped_count: skipped,
    classes: classes_ordered,
  }
}

///|
/// Driver: walk image/label pairs and write one YOLO `.txt` per
/// labelled image plus a global `classes.txt`.
async fn export_yolo_internal(
  image_dir : String,
  label_dir : String,
  dest_folder : String,
) -> ExportReply {
  ensure_dir(dest_folder) catch {
    e =>
      fail(
        "export_yolo_folder: cannot create dest folder '" +
        dest_folder +
        "': " +
        e.to_string(),
      )
  }
  let names = @fs.readdir(label_dir, include_hidden=false, sort=true) catch {
    _ => []
  }
  // Pre-walk to gather (stem -> anns) plus the ordered class list.
  let classes_ordered : Array[String] = []
  let pair_anns : Array[(String, Array[ExportAnn])] = []
  for name in names {
    let lname = lower(name)
    if !lname.has_suffix(".json") {
      continue
    }
    let (stem, _) = split_stem_ext(name)
    if stem.length() == 0 {
      continue
    }
    let img = find_image_filename(image_dir, stem)
    if img == "" {
      continue
    }
    let data = @fs.read_binary(join_path(label_dir, name)) catch {
      _ => continue
    }
    let text = @utf8.decode(data) catch { _ => continue }
    let anns = parse_export_anns(text)
    if anns.length() == 0 {
      continue
    }
    for a in anns {
      dedup_push(classes_ordered, a.type_)
    }
    pair_anns.push((stem, anns))
  }
  // Map class name -> id.
  let class_ids : Map[String, Int32] = Map([])
  let mut i = 0
  while i < classes_ordered.length() {
    class_ids[classes_ordered[i]] = i
    i = i + 1
  }
  // Build classes.txt first; if it fails we abort without orphan
  // per-image files (well, sort of — we may still have written empty
  // per-image txts from earlier ops on a re-run; the user can clear
  // dest_folder if they want a clean redo).
  let cls_buf = StringBuilder()
  let mut k = 0
  while k < classes_ordered.length() {
    cls_buf.write_string(classes_ordered[k])
    cls_buf.write_char('\n')
    k = k + 1
  }
  let classes_path = join_path(dest_folder, "classes.txt")
  if !write_text_or_log(classes_path, cls_buf.to_string()) {
    return {
      dest_folder,
      exported_count: 0,
      skipped_count: pair_anns.length(),
      classes: classes_ordered,
    }
  }
  let mut exported = 0
  let mut total_skipped = 0
  for triple in pair_anns {
    let (stem, anns) = triple
    let img_filename = find_image_filename(image_dir, stem)
    if img_filename == "" {
      total_skipped = total_skipped + 1
      continue
    }
    let image_path_real = join_path(image_dir, img_filename)
    let (w, h) = read_image_dims(image_path_real)
    if w <= 0 || h <= 0 {
      total_skipped = total_skipped + 1
      continue
    }
    let body = yolo_txt_for(class_ids, anns, w, h)
    let out_path = join_path(dest_folder, stem + ".txt")
    if write_text_or_log(out_path, body) {
      exported = exported + 1
    } else {
      total_skipped = total_skipped + 1
    }
  }
  {
    dest_folder,
    exported_count: exported,
    skipped_count: total_skipped,
    classes: classes_ordered,
  }
}

///|
/// Last segment of a path, with both `/` and `\` supported.
fn last_path_component(p : String) -> String {
  let (_dir, leaf) = split_dir_name(p)
  leaf
}

///|
/// Request to export a folder of labels as Pascal VOC `.xml` files.
/// `image_path` may be a directory or any file inside it (the file is
/// only used to resolve the image/label folder pair via the standard
/// convention). `dest_folder` is the destination directory which is
/// created if missing.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ExportVocRequest {
  image_path : String
  dest_folder : String
}

///|
#warnings("-unused_value")
async fn op_export_voc_folder(req : ExportVocRequest) -> ExportReply {
  if req.dest_folder == "" {
    fail("export_voc_folder: dest_folder is empty")
  }
  let image_dir = derive_image_dir(req.image_path)
  if image_dir == "" {
    fail("export_voc_folder: cannot determine image dir for " + req.image_path)
  }
  let label_dir = derive_label_dir_for_scan(image_dir)
  if label_dir == "" {
    fail(
      "export_voc_folder: cannot determine label dir for " +
      image_dir +
      " (image dir must follow the Image@<name> convention)",
    )
  }
  export_voc_internal(image_dir, label_dir, req.dest_folder)
}

///|
/// Request to export a folder of labels as YOLO `.txt` files plus a
/// global `classes.txt`. Same input conventions as `export_voc_folder`.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ExportYoloRequest {
  image_path : String
  dest_folder : String
}

///|
#warnings("-unused_value")
async fn op_export_yolo_folder(req : ExportYoloRequest) -> ExportReply {
  if req.dest_folder == "" {
    fail("export_yolo_folder: dest_folder is empty")
  }
  let image_dir = derive_image_dir(req.image_path)
  if image_dir == "" {
    fail("export_yolo_folder: cannot determine image dir for " + req.image_path)
  }
  let label_dir = derive_label_dir_for_scan(image_dir)
  if label_dir == "" {
    fail(
      "export_yolo_folder: cannot determine label dir for " +
      image_dir +
      " (image dir must follow the Image@<name> convention)",
    )
  }
  export_yolo_internal(image_dir, label_dir, req.dest_folder)
}

///|
/// Open a native folder picker dialog (Windows: IFileDialog via CEF;
/// Linux/macOS: platform equivalent) and resolve to the absolute path
/// of the chosen folder. Empty `path` means the user cancelled.
///
/// This is the proper 0.2.5 way to do folder picking: the CEF runtime
/// drives the native dialog and returns the absolute path directly,
/// no webkit-file-picker trick required. The JS side calls
/// `app.core.invokeOp("ext:labeler/pick_folder", { initial_dir })` and
/// reads back `{ path, cancelled }`.
///
/// `initial_dir` is optional; when set, the dialog opens at that
/// directory. Pass `""` to start at the framework default.
#derive(FromJson, ToJson, Eq, Debug)
pub struct PickFolderRequest {
  initial_dir : String
  /// Dialog title (`$f.Description` on Windows). Empty string falls
  /// back to "Select folder". Use this to distinguish input-folder
  /// vs output-folder dialogs in the UX — without it, the export
  /// path used to open a "Select image folder" dialog when it
  /// actually wanted an output folder, which confused callers.
  description : String
}

///|
#derive(ToJson, Eq, Debug)
pub struct PickFolderReply {
  path : String
  cancelled : Bool
}

///|
/// Open a native folder picker dialog and resolve to the absolute path
/// of the chosen folder. Empty `path` means the user cancelled.
///
/// On Windows we drive `System.Windows.Forms.FolderBrowserDialog` from
/// a one-shot `powershell.exe -NoProfile -NonInteractive` subprocess.
/// This is the most reliable approach: PowerShell runs the dialog in
/// its own UI thread, the dialog is parented to the user's desktop
/// (so it appears on top of the CEF window), and the chosen path is
/// written to stdout for us to read back. The async subprocess via
/// `@process.collect_stdout` integrates with Moon's event loop, so the
/// CEF UI stays responsive while the dialog is up.
///
/// Why not the Proton 0.2.5 `CommandWindow.choose_directory`? The C
/// side calls `IFileOpenDialog` with `FOS_PICKFOLDERS`, but on
/// CEF 150 the dialog renders as an OpenFileDialog (not a folder
/// picker) and the returned path is empty when the user picks a
/// folder. Reproduced and confirmed on Win10/11 + CEF 150.0.19. The
/// PowerShell path sidesteps CEF entirely.
///
/// The request context's `window` is unused on Windows (PowerShell
/// drives its own UI). It's still required by the typed registrar
/// signature, so we accept it but only consult it for the stdio
/// fallback path below.
async fn op_pick_folder(
  _ctx : @core.AppCommandRequestContext,
  req : PickFolderRequest,
) -> PickFolderReply {
  // Build the PowerShell command. Use a one-liner to keep argv
  // handling simple. Description text is the dialog title — when
  // the caller doesn't supply one (legacy clients or empty request)
  // we fall back to a generic "Select folder" so the dialog still
  // makes sense.
  // `SelectedPath` may have trailing whitespace on some PS versions;
  // the JS side .trim()s and we do too below.
  //
  // `$initialDir` / `$description` are substituted as single-quoted
  // PowerShell strings before the script is handed to PowerShell —
  // so they're literal constants from PowerShell's POV, not
  // variables that need runtime resolution. Empty strings mean
  // "no preset" / "use the generic title".
  let script =
    #|$initialDir = '__INITIAL_DIR__'
    #|Add-Type -AssemblyName System.Windows.Forms
    #|Add-Type -AssemblyName System.Drawing
    #|$f = New-Object System.Windows.Forms.FolderBrowserDialog
    #|$f.Description = '__DESCRIPTION__'
    #|$f.ShowNewFolderButton = $true
    #|if ($initialDir -ne '' -and (Test-Path -LiteralPath $initialDir)) {
    #|  $f.SelectedPath = (Resolve-Path -LiteralPath $initialDir).Path
    #|}
    #|if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    #|  Write-Output $f.SelectedPath
    #|}
  // PowerShell single-quote-escape any embedded single quotes in the
  // path / description, then substitute the placeholders.
  let initial = req.initial_dir
  let initial_escaped = initial.replace_all(old="'", new="''")
  let desc = if req.description == "" {
    "Select folder"
  } else {
    req.description
  }
  let desc_escaped = desc.replace_all(old="'", new="''")
  let script = script.replace(old="__INITIAL_DIR__", new=initial_escaped)
  let script = script.replace(old="__DESCRIPTION__", new=desc_escaped)
  // Use `-EncodedCommand` (Base64 UTF-16LE) instead of `-Command`.
  // PowerShell 5.1's `-Command` parses the input as the local code
  // page and chokes on a leading UTF-8 BOM (which Moon's string
  // literals carry by default on Windows). `-EncodedCommand` reads
  // the script as UTF-16LE, which is encoding-agnostic and the
  // official way to pass a non-trivial script.
  let encoded = ps_encode_command(script)
  let args : Array[String] = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
    encoded,
  ]
  // powershell.exe missing or sandboxed — surface as cancelled so
  // the UI keeps the previous folder rather than crashing. (We used
  // to log this to C:\Windows\Temp but that path was hard-coded for
  // a different machine, so the write would silently no-op on every
  // other host; the cancel-on-failure behaviour is what matters.)
  let ps = @process.run("powershell.exe", args, stdout=@process.Collect) catch {
    _ => return { path: "", cancelled: true, }
  }
  let code = ps.exit_code
  // PowerShell exits 0 on OK/Cancel, non-zero on hard error. Empty
  // stdout = user clicked Cancel; non-empty = picked path.
  if code != 0 {
    return { path: "", cancelled: true, }
  }
  let raw = ps.stdout_text() catch { _ => "" }
  let chosen = raw.trim().to_owned()
  if chosen == "" {
    { path: "", cancelled: true, }
  } else {
    { path: chosen, cancelled: false, }
  }
}

// =====================================================================
// Import pipeline — read Pascal VOC XML, YOLO TXT, or COCO instances
// JSON from external annotation sources and emit normalized
// `Label@<dataset>/<file_name>.json` files using the same
// `normalize_label_json` path the live editor uses. Mirrors the
// existing `export_voc_folder` / `export_yolo_folder` pipeline so
// the round-trip stays consistent.
// =====================================================================

///|
/// Request to import a folder of Pascal VOC `.xml` files. `src_dir` is
/// the path of the Annotations/ directory (or any flat directory of
/// `<stem>.xml` files). `dest_label_dir` is the destination directory
/// (typically `Label@<dataset>`); created if missing. Each XML's
/// `` element names the destination `<file_name>.json`.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ImportVocRequest {
  src_dir : String
  dest_label_dir : String
}

///|
/// Request to import a folder of YOLO `.txt` label files. `src_dir`
/// must contain `classes.txt` and one `<stem>.txt` per labelled
/// image. `image_dir` is the directory holding the actual image
/// files (needed to read width/height for denormalising the 0..1
/// bounding boxes). `dest_label_dir` is the destination.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ImportYoloRequest {
  src_dir : String
  image_dir : String
  dest_label_dir : String
}

///|
/// Request to import a COCO instances JSON file. `src_json` is the
/// path to a single `instances_*.json` file (it groups all images
/// and annotations). `image_root` is the base directory containing
/// the image files referenced by the JSON's `file_name` field
/// (commonly `train2017/` or `val2017/`). `dest_label_dir` is the
/// destination.
#derive(FromJson, ToJson, Eq, Debug)
pub struct ImportCocoRequest {
  src_json : String
  image_root : String
  dest_label_dir : String
}

///|
/// Result of any of the import ops. `imported_count` is the number
/// of label files successfully written; `skipped_count` is files we
/// could not parse or that yielded no annotations; `error_count` is
/// hard failures (read error, write failure). `errors` is capped at
/// 32 entries so a pathological input cannot blow up the wire reply.
#derive(ToJson, Eq, Debug)
pub struct ImportReply {
  imported_count : Int32
  skipped_count : Int32
  error_count : Int32
  classes : Array[String]
  errors : Array[String]
}

///|
/// Split a string on `\n` (trimming a trailing `\r`). Empty trailing
/// line is dropped. Returns the array of lines.
pub fn import_split_lines(s : String) -> Array[String] {
  let out : Array[String] = []
  let n = s.length()
  let mut start = 0
  let mut i = 0
  while i < n {
    if s[i] == '\n' {
      let mut end = i
      if end > start && s[end - 1] == '\r' {
        end = end - 1
      }
      out.push(s[start:end].to_string())
      start = i + 1
    }
    i = i + 1
  }
  if start < n {
    let mut end = n
    if end > start && s[end - 1] == '\r' {
      end = end - 1
    }
    out.push(s[start:end].to_string())
  }
  out
}

///|
/// Split a string on whitespace (space or tab). Consecutive
/// separators are collapsed. Returns the array of tokens.
pub fn import_split_whitespace(s : String) -> Array[String] {
  let out : Array[String] = []
  let n = s.length()
  let mut i = 0
  while i < n {
    let c = s[i]
    if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
      i = i + 1
      continue
    }
    let mut j = i + 1
    while j < n {
      let c2 = s[j]
      if c2 == ' ' || c2 == '\t' || c2 == '\r' || c2 == '\n' {
        break
      }
      j = j + 1
    }
    out.push(s[i:j].to_string())
    i = j
  }
  out
}

///|
/// Locate the body of the first occurrence of `<tag>...</tag>` (or
/// `<tag attrs>...</tag>`) starting at or after `from`. Returns the
/// body-start offset and the offset just past the closing tag's
/// `<`. Returns `(-1, -1)` if no such element exists. Self-closing
/// `<tag/>` is reported as not-found (no body to return).
pub fn xml_find_element(
  s : String,
  from : Int32,
  tag : String,
) -> (Int32, Int32) {
  let n = s.length()
  let open_prefix = "<" + tag
  let open_len = open_prefix.length()
  let close_suffix = "</" + tag + ">"
  let close_len = close_suffix.length()
  let mut i = from
  while i + open_len + 1 <= n {
    if s[i] != '<' {
      i = i + 1
      continue
    }
    // Match the `<tag` prefix.
    let mut k = 0
    while k < open_len && i + k < n && s[i + k] == open_prefix[k] {
      k = k + 1
    }
    if k != open_len {
      i = i + 1
      continue
    }
    // Char after `<tag` must be `>`, whitespace, or `/`.
    let after = if i + open_len < n { s[i + open_len] } else { '\u{0}' }
    if after != '>' &&
      after != ' ' &&
      after != '\t' &&
      after != '\n' &&
      after != '\r' &&
      after != '/' {
      i = i + 1
      continue
    }
    // Find the closing `>` of the open tag.
    let mut j = i + open_len
    while j < n && s[j] != '>' {
      j = j + 1
    }
    if j >= n {
      return (-1, -1)
    }
    // Self-closing `<tag/>` has no body.
    if j > i && s[j - 1] == '/' {
      return (-1, -1)
    }
    let body_start = j + 1
    // Walk forward to find `</tag>`.
    let mut p = body_start
    while p + close_len <= n {
      if s[p] == '<' && s[p:p + close_len] == close_suffix {
        return (body_start, p)
      }
      p = p + 1
    }
    return (-1, -1)
  }
  (-1, -1)
}

///|
/// Read the trimmed text content of `<tag>...</tag>` in `s`. Returns
/// `""` if not found.
pub fn xml_element_text(s : String, tag : String) -> String {
  let (bs, be) = xml_find_element(s, 0, tag)
  if bs < 0 {
    return ""
  }
  s[bs:be].to_string().trim().to_string()
}

///|
/// Parse a Pascal VOC `.xml` file and return one `ExportAnn` per
/// `<object>` block. Only `<bndbox>` shapes are supported — VOC has
/// no native polygon / keypoint concept. `<difficult>` objects are
/// kept (we don't have a `difficult` field in our schema, so the
/// user can post-filter from the JSON if they want to). Coordinates
/// are returned as absolute pixel values (the `<xmin>/<ymin>/<xmax>/
/// <ymax>` are already pixel-space in VOC). Invalid boxes
/// (non-integer, xmin>=xmax, ymin>=ymax) are silently dropped.
pub fn parse_voc_xml(text : String) -> Array[ExportAnn] {
  let out : Array[ExportAnn] = []
  let stripped = strip_bom(text)
  let n = stripped.length()
  let close_tag = "</object>"
  let close_len = close_tag.length()
  let mut from = 0
  while from < n {
    let (bs, be) = xml_find_element(stripped, from, "object")
    if bs < 0 {
      break
    }
    let body = stripped[bs:be].to_string()
    let name = xml_element_text(body, "name")
    let xmin_s = xml_element_text(body, "xmin")
    let ymin_s = xml_element_text(body, "ymin")
    let xmax_s = xml_element_text(body, "xmax")
    let ymax_s = xml_element_text(body, "ymax")
    if name != "" &&
      xmin_s != "" &&
      ymin_s != "" &&
      xmax_s != "" &&
      ymax_s != "" {
      let xmin = parse_int_range(xmin_s, 0, xmin_s.length())
      let ymin = parse_int_range(ymin_s, 0, ymin_s.length())
      let xmax = parse_int_range(xmax_s, 0, xmax_s.length())
      let ymax = parse_int_range(ymax_s, 0, ymax_s.length())
      if xmax > xmin && ymax > ymin && xmin >= 0 && ymin >= 0 {
        out.push({
          shape: "rect",
          type_: name,
          points: [
            (xmin.to_double(), ymin.to_double()),
            (xmax.to_double(), ymax.to_double()),
          ],
        })
      }
    }
    from = be + close_len
  }
  out
}

///|
/// Read `classes.txt` from `dir` and return the ordered list of
/// class names. Empty / missing file yields an empty array. Lines
/// starting with `#` are skipped. Lines may be either bare names or
/// `<id>\t<name>` (some YOLO writers prefix the row with an index) —
/// we take the last whitespace-separated token as the name.
async fn read_yolo_classes(dir : String) -> Array[String] {
  let path = join_path(dir, "classes.txt")
  let out : Array[String] = []
  let data = @fs.read_binary(path) catch { _ => return out }
  let text = @utf8.decode(data) catch { _ => return out }
  for line in import_split_lines(text) {
    let t = line.trim().to_string()
    if t == "" || t.has_prefix("#") {
      continue
    }
    let parts = import_split_whitespace(t)
    if parts.length() == 0 {
      continue
    } else if parts.length() == 1 {
      out.push(parts[0])
    } else {
      out.push(parts[parts.length() - 1])
    }
  }
  out
}

///|
/// Parse the body of one YOLO `<stem>.txt` file. Each line is
/// `class_id x_center y_center width height` (5 numbers, normalized
/// 0..1). A 6th token (confidence) is tolerated and ignored. Lines
/// starting with `#` or empty lines are skipped. Returns one
/// `ExportAnn` per valid line. `classes` is the ordered list from
/// `classes.txt` (index = class id). `img_w` and `img_h` are the
/// image dimensions in pixels; normalized values are denormalised
/// to absolute pixel coordinates.
pub fn parse_yolo_lines(
  lines : Array[String],
  classes : Array[String],
  img_w : Int32,
  img_h : Int32,
) -> Array[ExportAnn] {
  let out : Array[ExportAnn] = []
  for line in lines {
    let trimmed = line.trim().to_string()
    if trimmed == "" || trimmed.has_prefix("#") {
      continue
    }
    let parts = import_split_whitespace(trimmed)
    if parts.length() < 5 {
      continue
    }
    let class_id = parse_int_range(parts[0], 0, parts[0].length())
    if class_id < 0 || class_id >= classes.length() {
      continue
    }
    let x_c = parse_double_text(parts[1])
    let y_c = parse_double_text(parts[2])
    let w_n = parse_double_text(parts[3])
    let h_n = parse_double_text(parts[4])
    if x_c < 0.0 || y_c < 0.0 || w_n <= 0.0 || h_n <= 0.0 {
      continue
    }
    let img_w_d = img_w.to_double()
    let img_h_d = img_h.to_double()
    if img_w_d <= 0.0 || img_h_d <= 0.0 {
      continue
    }
    let w_px = w_n * img_w_d
    let h_px = h_n * img_h_d
    let cx_px = x_c * img_w_d
    let cy_px = y_c * img_h_d
    let xmin = cx_px - w_px / 2.0
    let ymin = cy_px - h_px / 2.0
    let xmax = cx_px + w_px / 2.0
    let ymax = cy_px + h_px / 2.0
    if xmax <= xmin || ymax <= ymin {
      continue
    }
    out.push({
      shape: "rect",
      type_: classes[class_id],
      points: [(xmin, ymin), (xmax, ymax)],
    })
  }
  out
}

///|
/// Build a normalized label JSON object from `ExportAnn[]` and the
/// source `img_name`. Reuses the same `normalize_label_json` path
/// the live editor uses so the imported files round-trip identically.
fn anns_to_label_json(anns : Array[ExportAnn], img_name : String) -> Json {
  let infos_in : Array[Json] = []
  for ann in anns {
    let pts : Array[Array[Double]] = []
    for p in ann.points {
      pts.push([p.0, p.1])
    }
    let shape = if ann.shape == "" {
      infer_shape_from_points(pts)
    } else {
      ann.shape
    }
    infos_in.push(
      Json::object(
        Map::from_array([
          ("id", Json::string(gen_label_id("obj"))),
          ("shape", Json::string(shape)),
          ("type", Json::string(ann.type_)),
          ("points", points_to_json(pts)),
        ]),
      ),
    )
  }
  let raw = Json::object(
    Map::from_array([
      ("img_name", Json::string(img_name)),
      ("infos", Json::array(infos_in)),
      ("bindings", Json::array([])),
    ]),
  )
  normalize_label_json(raw, img_name)
}

///|
/// Take a normalized label Json and write it to
/// `<dest_label_dir>/<img_stem>.json` as pretty-printed text. Returns
/// true on success, false on any write failure. `<img_stem>` is the
/// `img_name` without its `.ext` suffix.
async fn write_imported_label(
  dest_label_dir : String,
  img_name : String,
  normalized : Json,
) -> Bool {
  let (stem, _) = split_stem_ext(img_name)
  if stem == "" {
    return false
  }
  let out_path = join_path(dest_label_dir, stem + ".json")
  write_text_or_log(out_path, normalized.stringify())
}

///|
/// Push an error message into the import reply's `errors` array,
/// capped at 32 entries (pathological input won't blow up the wire
/// reply).
fn push_import_error(errors : Array[String], msg : String) -> Unit {
  if errors.length() < 32 {
    errors.push(msg)
  }
}

///|
/// Driver: walk a directory of Pascal VOC `.xml` files and write one
/// `<file_name>.json` per file into `dest_label_dir`. `file_name` is
/// read from each XML's `` element; fallbacks are the
/// `<folder>/<stem>` pair, then the source filename's stem. Empty
/// or unparseable XMLs are counted as skipped; missing source dir is
/// a hard error.
async fn import_voc_internal(
  src_dir : String,
  dest_label_dir : String,
) -> ImportReply {
  if src_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_voc_folder: src_dir is empty"],
    }
  }
  if dest_label_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_voc_folder: dest_label_dir is empty"],
    }
  }
  ensure_dir(dest_label_dir) catch {
    e =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: [
          "import_voc_folder: cannot create dest_label_dir '" +
          dest_label_dir +
          "': " +
          e.to_string(),
        ],
      }
  }
  let names = @fs.readdir(src_dir, include_hidden=false, sort=true) catch {
    _ =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: ["import_voc_folder: cannot read src_dir '" + src_dir + "'"],
      }
  }
  let mut imported = 0
  let mut skipped = 0
  let classes_ordered : Array[String] = []
  let errors : Array[String] = []
  for name in names {
    let lname = lower(name)
    if !lname.has_suffix(".xml") {
      continue
    }
    let src_path = join_path(src_dir, name)
    let data = @fs.read_binary(src_path) catch {
      e => {
        skipped = skipped + 1
        push_import_error(
          errors,
          "read failed for " + src_path + ": " + e.to_string(),
        )
        continue
      }
    }
    let text = @utf8.decode(data) catch {
      _ => {
        skipped = skipped + 1
        push_import_error(errors, "decode failed for " + src_path)
        continue
      }
    }
    // img_name: prefer ``, else `<folder>/<stem>`, else `<stem>`.
    let stem = {
      let (s, _) = split_stem_ext(name)
      s
    }
    let folder = xml_element_text(text, "folder")
    let fname = xml_element_text(text, "filename")
    let img_name = if fname != "" {
      fname
    } else if folder != "" {
      folder + "/" + stem + ".jpg"
    } else {
      stem + ".jpg"
    }
    let anns = parse_voc_xml(text)
    if anns.length() == 0 {
      skipped = skipped + 1
      push_import_error(errors, "no <object> in " + src_path)
      continue
    }
    for a in anns {
      dedup_push(classes_ordered, a.type_)
    }
    let normalized = anns_to_label_json(anns, img_name)
    if write_imported_label(dest_label_dir, img_name, normalized) {
      imported = imported + 1
    } else {
      skipped = skipped + 1
      push_import_error(errors, "write failed for " + stem + ".json")
    }
  }
  {
    imported_count: imported,
    skipped_count: skipped,
    error_count: errors.length(),
    classes: classes_ordered,
    errors,
  }
}

///|
/// Driver: walk a directory of YOLO `.txt` label files and write one
/// `<file_stem>.json` per file into `dest_label_dir`. Reads
/// `classes.txt` from `src_dir` and uses `image_dir` to denormalise
/// bbox coordinates. Files whose stem has no matching image are
/// skipped (we can't denormalise without image dims).
async fn import_yolo_internal(
  src_dir : String,
  image_dir : String,
  dest_label_dir : String,
) -> ImportReply {
  if src_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_yolo_folder: src_dir is empty"],
    }
  }
  if image_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_yolo_folder: image_dir is empty"],
    }
  }
  if dest_label_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_yolo_folder: dest_label_dir is empty"],
    }
  }
  ensure_dir(dest_label_dir) catch {
    e =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: [
          "import_yolo_folder: cannot create dest_label_dir '" +
          dest_label_dir +
          "': " +
          e.to_string(),
        ],
      }
  }
  let classes = read_yolo_classes(src_dir)
  if classes.length() == 0 {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_yolo_folder: classes.txt missing or empty in " + src_dir],
    }
  }
  let names = @fs.readdir(src_dir, include_hidden=false, sort=true) catch {
    _ =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: ["import_yolo_folder: cannot read src_dir '" + src_dir + "'"],
      }
  }
  let mut imported = 0
  let mut skipped = 0
  let classes_ordered : Array[String] = []
  let errors : Array[String] = []
  for name in names {
    let lname = lower(name)
    if !lname.has_suffix(".txt") || lname == "classes.txt" {
      continue
    }
    let (stem, _) = split_stem_ext(name)
    if stem == "" {
      continue
    }
    let img_filename = find_image_filename(image_dir, stem)
    if img_filename == "" {
      skipped = skipped + 1
      push_import_error(
        errors,
        "no image found in " + image_dir + " for stem " + stem,
      )
      continue
    }
    let src_path = join_path(src_dir, name)
    let data = @fs.read_binary(src_path) catch {
      e => {
        skipped = skipped + 1
        push_import_error(
          errors,
          "read failed for " + src_path + ": " + e.to_string(),
        )
        continue
      }
    }
    let text = @utf8.decode(data) catch {
      _ => {
        skipped = skipped + 1
        push_import_error(errors, "decode failed for " + src_path)
        continue
      }
    }
    let (img_w, img_h) = read_image_dims(join_path(image_dir, img_filename))
    if img_w <= 0 || img_h <= 0 {
      skipped = skipped + 1
      push_import_error(
        errors,
        "cannot read image dims for " +
        img_filename +
        " (only PNG / JPEG / BMP / GIF / TGA / QOI are supported)",
      )
      continue
    }
    let lines = import_split_lines(text)
    let anns = parse_yolo_lines(lines, classes, img_w, img_h)
    if anns.length() == 0 {
      skipped = skipped + 1
      push_import_error(errors, "no valid lines in " + src_path)
      continue
    }
    for a in anns {
      dedup_push(classes_ordered, a.type_)
    }
    let normalized = anns_to_label_json(anns, img_filename)
    if write_imported_label(dest_label_dir, img_filename, normalized) {
      imported = imported + 1
    } else {
      skipped = skipped + 1
      push_import_error(errors, "write failed for " + stem + ".json")
    }
  }
  {
    imported_count: imported,
    skipped_count: skipped,
    error_count: errors.length(),
    classes: classes_ordered,
    errors,
  }
}

///|
/// Driver: parse a COCO instances JSON and write one
/// `<file_name>.json` per image with annotations into
/// `dest_label_dir`. `image_root` is the directory holding the
/// images referenced by the JSON's `file_name` field. Annotations
/// lacking `bbox` (segmentation-only) are skipped with a note — our
/// schema has no native segmentation. Categories without a `name`
/// use the stringified `id` as the type.
async fn import_coco_internal(
  src_json : String,
  image_root : String,
  dest_label_dir : String,
) -> ImportReply {
  if src_json == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_coco_file: src_json is empty"],
    }
  }
  if dest_label_dir == "" {
    return {
      imported_count: 0,
      skipped_count: 0,
      error_count: 1,
      classes: [],
      errors: ["import_coco_file: dest_label_dir is empty"],
    }
  }
  ensure_dir(dest_label_dir) catch {
    e =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: [
          "import_coco_file: cannot create dest_label_dir '" +
          dest_label_dir +
          "': " +
          e.to_string(),
        ],
      }
  }
  let data = @fs.read_binary(src_json) catch {
    e =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: [
          "import_coco_file: cannot read src_json '" +
          src_json +
          "': " +
          e.to_string(),
        ],
      }
  }
  let text = strip_bom(@utf8.decode(data) catch { _ => "" })
  let raw = @json.parse(text) catch {
    e =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: [
          "import_coco_file: cannot parse JSON '" +
          src_json +
          "': " +
          e.to_string(),
        ],
      }
  }
  let root_obj : Map[String, Json] = match raw {
    Object(m) => m
    _ =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: ["import_coco_file: top-level JSON is not an object"],
      }
  }
  // Build category id -> name map.
  let cat_id_to_name : Map[String, String] = Map::from_array([])
  match root_obj.get("categories") {
    Some(Array(arr)) =>
      for entry in arr {
        match entry {
          Object(o) => {
            let id = match o.get("id") {
              Some(Number(n, ..)) => n.to_int().to_string()
              Some(String(s)) => s
              _ => continue
            }
            let name = match o.get("name") {
              Some(String(s)) => s
              _ => id
            }
            cat_id_to_name.set(id, name)
          }
          _ => ()
        }
      }
    _ => ()
  }
  // Build image_id -> file_name map. We also keep an ordered array of
  // (id, file_name) tuples so the second pass can `await` the async
  // write call (Map::each closures are sync).
  let image_id_to_file : Map[String, String] = Map::from_array([])
  let image_id_to_file_order : Array[(String, String)] = []
  match root_obj.get("images") {
    Some(Array(arr)) =>
      for entry in arr {
        match entry {
          Object(o) => {
            let id = match o.get("id") {
              Some(Number(n, ..)) => n.to_int().to_string()
              Some(String(s)) => s
              _ => continue
            }
            let file = match o.get("file_name") {
              Some(String(s)) => s
              _ => continue
            }
            image_id_to_file.set(id, file)
            image_id_to_file_order.push((id, file))
          }
          _ => ()
        }
      }
    _ =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: ["import_coco_file: no `images` array"],
      }
  }
  // Group annotations by image_id.
  let anns_by_image : Map[String, Array[ExportAnn]] = Map::from_array([])
  let mut skipped_no_bbox = 0
  match root_obj.get("annotations") {
    Some(Array(arr)) =>
      for entry in arr {
        match entry {
          Object(o) => {
            let image_id = match o.get("image_id") {
              Some(Number(n, ..)) => n.to_int().to_string()
              Some(String(s)) => s
              _ => {
                skipped_no_bbox = skipped_no_bbox + 1
                continue
              }
            }
            let category_id = match o.get("category_id") {
              Some(Number(n, ..)) => n.to_int().to_string()
              Some(String(s)) => s
              _ => {
                skipped_no_bbox = skipped_no_bbox + 1
                continue
              }
            }
            let cat_name = match cat_id_to_name.get(category_id) {
              Some(n) => n
              None => category_id
            }
            // bbox = [x, y, w, h] in absolute pixel coords (or
            // normalized — COCO spec is absolute; we honour absolute
            // and trust upstream datasets to be consistent).
            match o.get("bbox") {
              Some(Array(bbox_arr)) =>
                if bbox_arr.length() >= 4 {
                  let x = match bbox_arr[0] {
                    Number(n, ..) => n
                    _ => 0.0
                  }
                  let y = match bbox_arr[1] {
                    Number(n, ..) => n
                    _ => 0.0
                  }
                  let w = match bbox_arr[2] {
                    Number(n, ..) => n
                    _ => 0.0
                  }
                  let h = match bbox_arr[3] {
                    Number(n, ..) => n
                    _ => 0.0
                  }
                  if w > 0.0 && h > 0.0 {
                    let ann : ExportAnn = {
                      shape: "rect",
                      type_: cat_name,
                      points: [(x, y), (x + w, y + h)],
                    }
                    match anns_by_image.get(image_id) {
                      Some(list) => list.push(ann)
                      None => anns_by_image.set(image_id, [ann])
                    }
                  } else {
                    skipped_no_bbox = skipped_no_bbox + 1
                  }
                } else {
                  skipped_no_bbox = skipped_no_bbox + 1
                }
              _ => skipped_no_bbox = skipped_no_bbox + 1
            }
          }
          _ => skipped_no_bbox = skipped_no_bbox + 1
        }
      }
    _ =>
      return {
        imported_count: 0,
        skipped_count: 0,
        error_count: 1,
        classes: [],
        errors: ["import_coco_file: no `annotations` array"],
      }
  }
  let _ = skipped_no_bbox
  // Walk image_id_to_file in id order and write one label per image
  // with annotations.
  let mut imported = 0
  let mut skipped = 0
  let classes_ordered : Array[String] = []
  let errors : Array[String] = []
  for entry in image_id_to_file_order {
    let (id_str, file_name) = entry
    let anns_opt = anns_by_image.get(id_str)
    let anns : Array[ExportAnn] = match anns_opt {
      Some(a) => a
      None => []
    }
    if anns.length() == 0 {
      skipped = skipped + 1
      continue
    }
    // The dest image filename is `<file_name>` (basename). If the
    // COCO `file_name` includes a subdirectory like `train2017/...`,
    // we strip it so the resulting JSON keys match the basename that
    // the user will load via `list_images`.
    let (_, basename) = split_dir_name(file_name)
    let img_name = if basename != "" { basename } else { file_name }
    for a in anns {
      dedup_push(classes_ordered, a.type_)
    }
    let normalized = anns_to_label_json(anns, img_name)
    if write_imported_label(dest_label_dir, img_name, normalized) {
      imported = imported + 1
    } else {
      skipped = skipped + 1
      push_import_error(errors, "write failed for " + img_name + ".json")
    }
  }
  let _ = image_root
  {
    imported_count: imported,
    skipped_count: skipped,
    error_count: errors.length(),
    classes: classes_ordered,
    errors,
  }
}

// ---------------------------------------------------------------------
// op_handlers — thin wrappers that validate the request, run the
// internal driver, and let any error propagate as a structured
// failure to the typed IPC layer.
// ---------------------------------------------------------------------

///|
async fn op_import_voc_folder(req : ImportVocRequest) -> ImportReply {
  if req.src_dir == "" {
    fail("import_voc_folder: src_dir is empty")
  }
  if req.dest_label_dir == "" {
    fail("import_voc_folder: dest_label_dir is empty")
  }
  import_voc_internal(req.src_dir, req.dest_label_dir)
}

///|
async fn op_import_yolo_folder(req : ImportYoloRequest) -> ImportReply {
  if req.src_dir == "" {
    fail("import_yolo_folder: src_dir is empty")
  }
  if req.image_dir == "" {
    fail("import_yolo_folder: image_dir is empty")
  }
  if req.dest_label_dir == "" {
    fail("import_yolo_folder: dest_label_dir is empty")
  }
  import_yolo_internal(req.src_dir, req.image_dir, req.dest_label_dir)
}

///|
async fn op_import_coco_file(req : ImportCocoRequest) -> ImportReply {
  if req.src_json == "" {
    fail("import_coco_file: src_json is empty")
  }
  if req.dest_label_dir == "" {
    fail("import_coco_file: dest_label_dir is empty")
  }
  import_coco_internal(req.src_json, req.image_root, req.dest_label_dir)
}
