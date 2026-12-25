import type { ImageContent } from "./content.ts";

/** Thumbnails only need to fill a ~25-cell gallery slot; keep them small so the
 * data survives kitty transmission through tmux passthrough. */
export const PREVIEW_MAX_DIMENSION = 480;
export const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

type ResizedImage = { data: string; mimeType: string };

export interface PreviewResizeDeps {
	/** Resize raw image bytes within the given bounds (pi's WASM resizer). */
	resizeImage: (
		bytes: Uint8Array,
		mimeType: string,
		options: { maxWidth: number; maxHeight: number; maxBytes: number },
	) => Promise<ResizedImage | null>;
	/** Re-encode an image as PNG (kitty's f=100 transmission requires PNG). */
	convertToPng: (
		data: string,
		mimeType: string,
	) => Promise<ResizedImage | null>;
}

/**
 * Build a small PNG thumbnail for the gallery preview. The kitty graphics
 * transmission uses f=100 (PNG), so the result is always converted to PNG;
 * a non-PNG payload would render as a blank block.
 */
export async function resizeForPreview(
	image: ImageContent,
	deps: PreviewResizeDeps,
	maxDimension = PREVIEW_MAX_DIMENSION,
): Promise<ImageContent> {
	try {
		const bytes = Buffer.from(image.data, "base64");
		const resized = await deps.resizeImage(bytes, image.mimeType, {
			maxWidth: maxDimension,
			maxHeight: maxDimension,
			maxBytes: PREVIEW_MAX_BYTES,
		});
		const small = resized ?? { data: image.data, mimeType: image.mimeType };
		const png = await deps.convertToPng(small.data, small.mimeType);
		const final = png ?? small;
		return { type: "image", data: final.data, mimeType: final.mimeType };
	} catch {
		return image;
	}
}

/**
 * Chat images fill up to 60 cells, about 960 px on a high-density display.
 * PNGs are mostly screenshots, which need that size for readable text and
 * compress well. Photos do neither, so they are sent smaller.
 */
export const CHAT_SCREENSHOT_DIMENSION = 960;
export const CHAT_PHOTO_DIMENSION = 640;

/** Build the PNG shown in the transcript, or null if the image can't be read. */
export async function resizeForChat(
	image: ImageContent,
	deps: PreviewResizeDeps,
): Promise<ImageContent | null> {
	const limit =
		image.mimeType === "image/png"
			? CHAT_SCREENSHOT_DIMENSION
			: CHAT_PHOTO_DIMENSION;
	const result = await resizeForPreview(image, deps, limit);
	return result.mimeType === "image/png" ? result : null;
}
