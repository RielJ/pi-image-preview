import type { ImageContent } from "./content.ts";

/**
 * Prepares and sends chat images in the background.
 *
 * A session can hold dozens of photos. Converting and sending them while pi
 * draws a frame blocks typing for seconds, because terminal writes are
 * synchronous. The queue prepares one small PNG at a time, sends it, and lets
 * pi handle input before the next one. The image asked for last goes first:
 * pi renders top to bottom, so that is the one at the bottom of the screen.
 */

export type Size = { columns: number; rows: number };

/** Returns a PNG small enough to send, or null if the image can't be shown. */
export type PrepareImage = (image: ImageContent) => Promise<ImageContent | null>;

export type QueuedImage = {
	readonly source: ImageContent;
	readonly imageId: number;
	/** Cell size of the latest render. */
	size: Size;
	/** PNG that is sent to the terminal, once prepared. */
	png?: string;
	failed: boolean;
	/** Set after the first send. Placeholders are only drawn from then on. */
	sent?: { at: number; viewers: Set<string> };
	/** Changes when the drawn lines must be built again. */
	version: number;
};

export type ImageQueueOptions = {
	prepare: PrepareImage;
	/** False while nobody can receive the data, for example in a hidden window. */
	canSend: () => boolean;
	/** The kitty windows that receive what is sent now. */
	viewers: () => readonly string[];
	/** Draws finished images. `resent` means the terminal must repaint them. */
	redraw: (resent: boolean) => void;
	allocateId: () => number;
	/** Writes image data to the terminal. Absent when pi sends it itself. */
	transmit?: (png: string, imageId: number, size: Size) => void;
	/** Changes the cell area of an image the terminal already has. */
	place?: (imageId: number, size: Size) => void;
};

/** A finished image above the visible area makes pi redraw the whole chat. */
const REDRAW_INTERVAL_MS = 2000;
/** PNGs up to this base64 length and size are sent as they are. */
const SMALL_PNG_LENGTH = 128 * 1024;
const SMALL_PNG_DIMENSION = 1000;

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

export function isSmallPng(image: ImageContent): boolean {
	if (image.mimeType !== "image/png" || image.data.length > SMALL_PNG_LENGTH) {
		return false;
	}
	const header = Buffer.from(image.data.slice(0, 32), "base64");
	return (
		header.length >= 24 &&
		header.readUInt32BE(16) <= SMALL_PNG_DIMENSION &&
		header.readUInt32BE(20) <= SMALL_PNG_DIMENSION
	);
}

export class ImageQueue {
	private readonly images = new Map<string, QueuedImage>();
	private readonly waiting = new Set<QueuedImage>();
	private readonly options: ImageQueueOptions;
	private running = false;
	private stopped = false;

	constructor(options: ImageQueueOptions) {
		this.options = options;
	}

	/**
	 * Finds or adds an image by its data. pi rebuilds its Image components, so
	 * they can't hold this state.
	 */
	get(source: ImageContent): QueuedImage {
		let image = this.images.get(source.data);
		if (!image) {
			image = {
				source,
				imageId: this.options.allocateId(),
				size: { columns: 0, rows: 0 },
				failed: false,
				version: 0,
			};
			this.images.set(source.data, image);
		}
		return image;
	}

	/** Asks for an image at a cell size. Never waits for conversion. */
	request(image: QueuedImage, size: Size): void {
		const resized =
			image.size.columns !== size.columns || image.size.rows !== size.rows;
		image.size = size;
		if (image.failed) return;
		if (!this.isDelivered(image)) {
			if (!image.png && isSmallPng(image.source)) {
				image.png = image.source.data;
				if (this.options.canSend()) {
					this.send(image);
					return;
				}
			}
			// Delete first, so that asking again moves it to the front.
			this.waiting.delete(image);
			this.waiting.add(image);
			this.resume();
		}
		// The terminal has the pixels already; only the cell area changed.
		if (resized && image.sent && this.options.canSend()) {
			this.options.place?.(image.imageId, size);
		}
	}

	/** Marks images sent at or after `since` as possibly lost. */
	forgetSentSince(since: number): void {
		for (const image of this.images.values()) {
			if (image.sent && image.sent.at >= since) {
				image.sent.viewers.clear();
				this.waiting.add(image);
			}
		}
	}

	/** Continues sending, for example after the window becomes visible. */
	resume(): void {
		if (this.running || this.stopped || this.waiting.size === 0) return;
		if (!this.options.canSend()) return;
		this.running = true;
		void this.run().finally(() => {
			this.running = false;
		});
	}

	stop(): void {
		this.stopped = true;
		this.waiting.clear();
		this.images.clear();
	}

	private isDelivered(image: QueuedImage): boolean {
		const { sent } = image;
		if (!sent || sent.viewers.size === 0) return false;
		return this.options.viewers().every((viewer) => sent.viewers.has(viewer));
	}

	private send(image: QueuedImage): void {
		if (!image.png) return;
		const viewers = image.sent?.viewers ?? new Set<string>();
		for (const viewer of this.options.viewers()) viewers.add(viewer);
		this.options.transmit?.(image.png, image.imageId, image.size);
		image.sent = { at: Date.now(), viewers };
		image.version++;
	}

	private async run(): Promise<void> {
		let lastRedraw = 0;
		let finished = false;
		let resent = false;
		const redraw = () => {
			if (finished) this.options.redraw(resent);
			lastRedraw = Date.now();
			finished = false;
			resent = false;
		};
		// Let the current frame ask for all its images before picking one.
		await pause();
		while (!this.stopped && this.options.canSend()) {
			const image = [...this.waiting].at(-1);
			if (!image) break;
			if (!image.png && !image.failed) {
				await this.prepare(image);
				// The window or the viewers may have changed in the meantime.
				if (this.stopped || !this.options.canSend()) break;
			}
			this.waiting.delete(image);
			if (image.png) {
				resent ||= image.sent !== undefined;
				this.send(image);
			}
			finished = true;
			if (Date.now() - lastRedraw >= REDRAW_INTERVAL_MS) redraw();
			await pause();
		}
		if (!this.stopped) redraw();
	}

	private async prepare(image: QueuedImage): Promise<void> {
		const result = await this.options.prepare(image.source).catch(() => null);
		if (result?.mimeType === "image/png") image.png = result.data;
		else image.failed = true;
		image.version++;
	}
}
