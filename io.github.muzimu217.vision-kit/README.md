# Vision Kit

Give your PI-Desktop agent eyes: `read_image` reads a local image file and returns it as a **multimodal image block** on the tool result, so vision-capable models can actually see and analyze it. The built-in Read tool is text-only — this plugin closes that gap (originally demonstrated by the community in [vastsa/PI-Desktop#1073](https://github.com/vastsa/PI-Desktop/issues/1073)).

## The `read_image` agent tool

- **Input**: `path` — absolute path or workspace-relative path.
- **Formats**: png / jpg / jpeg / webp / gif. Two host attachment limits apply, and both are enforced here so a call never returns an image the host then refuses to inline: at most **10,000,000 bytes** (`MAX_INLINE_IMAGE_BYTES`, which is 1e7 — slightly under 10 MiB) and at most **8000 pixels per edge** (`MAX_INLINE_IMAGE_EDGE_PX`). The MIME type is taken from the file's magic bytes, not its name, so a JPEG saved as `chart.png` is attached as `image/jpeg` (the extension is only a hint); a file whose magic bytes are not one of the five formats is refused. Files are read in 8 MiB slices, because the host caps a single `fs.readRange` call at that size, and the base64 is produced slice by slice instead of copying the file first.
- **Also**: `image_info` reports format/dimensions/size without decoding, through the same probe as `read_image` — it refuses the files `read_image` refuses, never reports the extension as the format, and warns when the pixels exceed the 8000px limit. `list_images` enumerates workspace images (capped at 200) and reports a host failure — no workspace open, permission refused — instead of an empty workspace.
- **Model requirement**: the session model must accept image input (any vision-capable model). The image is attached to the tool result as a multimodal block; text-only models will only see the text summary.
- **Safety model**:
  - All file access goes through the host's scoped fs API. Images inside the open workspace read silently under the declared `fs.read` scope (`**/*.png`, `**/*.jpg`, `**/*.jpeg`, `**/*.webp`, `**/*.gif`); anything outside the plugin's workspace root is refused by the host. `fs.read` has no consent prompt, so there is nothing to approve and the tool reports the refusal instead of retrying. The host's secret-file denylist (`.env`, keys, `.git`, …) always applies.
  - Read-only: no network egress is declared, no writes, no deletes, nothing is executed from image content.
  - Image bytes are attached to the current conversation as model input only — never uploaded anywhere else.
- **Plan mode**: declared via `planSafeActions`, so the agent can look at mockups and screenshots while planning.

## Install

Install from the PI-Desktop plugin center (search "Vision Kit"), or load this folder as a development plugin.

## License

MIT
