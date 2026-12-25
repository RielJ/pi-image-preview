import {
	Container,
	getCapabilities,
	getCellDimensions,
	getPngDimensions,
	Image,
	type ImageDimensions,
	imageFallback,
	type ImageOptions,
	type ImageTheme,
	setCapabilities,
	type TerminalCapabilities,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	currentKittyViewers,
	detectImageProtocol,
	imageEpoch,
	isInTmuxSession,
	isWindowVisible,
	watchTmuxClients,
} from "./image-protocol.ts";
import {
	ImageQueue,
	type PrepareImage,
	type QueuedImage,
	type Size,
} from "./image-queue.ts";
import {
	allocateImageId,
	buildPlaceholderRow,
	transmitImageWithPlaceholder,
	updatePlacement,
} from "./kitty-placeholder.ts";

/**
 * Draws chat images (tool results, sent attachments) inline inside tmux, the
 * way pi draws them directly in kitty, Ghostty, WezTerm or Rex.
 *
 * pi-tui reports `images: null` inside tmux because direct kitty placements
 * are not tied to a pane, and pi then skips creating Image components at all.
 * While every client viewing this pane speaks kitty, this module sets
 * `images: "kitty"` so pi builds its images exactly as in kitty or Rex, and
 * patches Image.render to swap the direct placement for Unicode placeholders,
 * which tmux stores as pane text. Images are shrunk and sent in the background
 * (see image-queue.ts); until then a text line holds their place. When another
 * client views the pane (a phone over SSH), pi's own capabilities come back and
 * images fall back to text.
 *
 * Where pi-tui already draws kitty images (outside tmux), it keeps doing so.
 * Only the data changes: pi gets a small PNG made in the background, instead of
 * converting every full-size photo while it draws the first frame.
 */

type ImageInternals = {
	base64Data: string;
	mimeType: string;
	dimensions: ImageDimensions;
	theme: ImageTheme;
	options: ImageOptions;
};

type Renderable = { render(width: number): string[] };
type RenderFn = (this: Renderable, width: number) => string[];
type Redrawable = {
	invalidate(): void;
	requestRender(force?: boolean): void;
	terminal: unknown;
};

const PATCHED = Symbol.for("pi-image-preview.inline-images");
/** Lines per component, so an unchanged image returns the same array. */
const rendered = new WeakMap<object, { key: string; lines: string[] }>();

/** Reads `c=` and `r=` from the kitty sequence pi-tui produced. */
export function parsePlacementSize(
	sequence: string,
): { columns: number; rows: number } | null {
	const columns = /[_,;]c=(\d+)/.exec(sequence);
	const rows = /[_,;]r=(\d+)/.exec(sequence);
	if (!columns || !rows) return null;
	return { columns: Number(columns[1]), rows: Number(rows[1]) };
}

export function placeholderLines(
	imageId: number,
	columns: number,
	rows: number,
): string[] {
	return Array.from({ length: rows }, (_, row) =>
		buildPlaceholderRow(imageId, row, columns),
	);
}

/**
 * Asks pi-tui for the cell size without giving it the image, so it neither
 * converts nor encodes the full-size data.
 */
function measure(
	image: ImageInternals,
	png: string | undefined,
	original: RenderFn,
	imageId: number,
	width: number,
): Size | null {
	let { widthPx, heightPx } = image.dimensions;
	const shown = png ? getPngDimensions(png.slice(0, 64)) : null;
	// Conversion applies EXIF rotation, which can swap the sides. A shrunk image
	// can round to a square, which says nothing about rotation.
	if (
		shown &&
		(widthPx - heightPx) * (shown.widthPx - shown.heightPx) < 0
	) {
		[widthPx, heightPx] = [heightPx, widthPx];
	}
	// One byte of data: pi-tui treats an empty string as "no image".
	const probe = new Image(
		"AA==",
		"image/png",
		image.theme,
		{ ...image.options, imageId },
		{ widthPx, heightPx },
	);
	return parsePlacementSize(original.call(probe, width)[0] ?? "");
}

function renderInline(
	self: Renderable,
	queue: ImageQueue,
	original: RenderFn,
	width: number,
): string[] {
	// SAFETY: only installed on Image.prototype; pi-tui's Image keeps these as
	// TypeScript-private fields, which are plain properties at runtime.
	const image = self as unknown as ImageInternals;
	const queued = queue.get({
		type: "image",
		data: image.base64Data,
		mimeType: image.mimeType,
	});
	const cell = getCellDimensions();
	const keyNow = () =>
		`${width}:${imageEpoch()}:${cell.widthPx}x${cell.heightPx}:${queued.version}`;
	const previous = rendered.get(self);
	if (previous?.key === keyNow()) return previous.lines;

	const size = measure(image, queued.png, original, queued.imageId, width);
	if (size) queue.request(queued, size);

	const lines =
		size && queued.sent
			? placeholderLines(queued.imageId, size.columns, size.rows)
			: textLines(image, queued, size, width);
	rendered.set(self, { key: keyNow(), lines });
	return lines;
}

/** The line shown while an image loads, or in its place if it can't be shown. */
function textLines(
	image: ImageInternals,
	queued: QueuedImage,
	size: Size | null,
	width: number,
): string[] {
	const label = imageFallback(
		image.mimeType,
		image.dimensions,
		image.options.filename,
	);
	const loading = size && !queued.failed;
	const text = loading ? `${label} loading…` : label;
	const lines = [truncateToWidth(image.theme.fallbackColor(text), width)];
	// Keep the space the image will take, so the chat doesn't jump.
	while (loading && lines.length < size.rows) lines.push("");
	return lines;
}

/** The small image pi-tui draws in place of each full-size one. */
const substitutes = new WeakMap<object, { image: Image; cell: string }>();

function renderNative(
	self: Renderable,
	queue: ImageQueue,
	original: RenderFn,
	width: number,
): string[] {
	// SAFETY: see renderInline.
	const image = self as unknown as ImageInternals;
	const queued = queue.get({
		type: "image",
		data: image.base64Data,
		mimeType: image.mimeType,
	});
	if (!queued.sent) {
		const size = measure(image, undefined, original, queued.imageId, width);
		if (size) queue.request(queued, size);
		if (!queued.sent) return textLines(image, queued, size, width);
	}

	const { widthPx, heightPx } = getCellDimensions();
	const cell = `${widthPx}x${heightPx}`;
	let substitute = substitutes.get(self);
	if (!substitute) {
		const small = new Image(
			queued.png ?? "",
			"image/png",
			image.theme,
			image.options,
		);
		substitute = { image: small, cell };
		substitutes.set(self, substitute);
	} else if (substitute.cell !== cell) {
		substitute.image.invalidate();
		substitute.cell = cell;
	}
	// pi-tui caches these lines, and sends the data again only when they change.
	return original.call(substitute.image, width);
}

// ── Redraw on client change ────────────────────────────────

let tui: Redrawable | undefined;

/**
 * Grabs the TUI instance on its next frame, then restores Container.render.
 * Returns a function that restores it early if no frame was drawn.
 */
function captureTui(): () => void {
	if (tui) return () => {};
	// SAFETY: Container declares render(width): string[]; this only widens `this`.
	const proto = Container.prototype as unknown as { render: RenderFn };
	const original = proto.render;
	const capture = function (this: Renderable, width: number) {
		// SAFETY: fields are checked below before the value is kept.
		const candidate = this as unknown as Partial<Redrawable>;
		if (
			candidate.terminal &&
			typeof candidate.requestRender === "function" &&
			typeof candidate.invalidate === "function"
		) {
			tui = candidate as Redrawable;
			proto.render = original;
		}
		return original.call(this, width);
	};
	proto.render = capture;
	return () => {
		if (proto.render === capture) proto.render = original;
	};
}

/**
 * pi decides whether a tool result gets an Image component when it builds the
 * result, and rebuilds it on invalidate. Invalidating the whole tree therefore
 * adds images that were skipped while a non-kitty client was viewing, and
 * drops them when one arrives.
 */
function redraw(): void {
	tui?.invalidate();
	tui?.requestRender(true);
}

// ── Capability override ────────────────────────────────

/** pi-tui's own capabilities, saved while the override is active. */
let saved: TerminalCapabilities | undefined;

function overriding(): boolean {
	return saved !== undefined;
}

/** Turns the kitty override on or off to match the current tmux viewers. */
function syncCapabilities(): void {
	const wanted = detectImageProtocol() === "kitty";
	// pi resets its capability cache when terminal settings change, which
	// drops the override, so re-apply it whenever it is missing.
	if (wanted && getCapabilities().images !== "kitty") {
		saved ??= getCapabilities();
		setCapabilities({ ...getCapabilities(), images: "kitty" });
	} else if (!wanted && saved) {
		setCapabilities(saved);
		saved = undefined;
	}
}

// ── Install ────────────────────────────────────────────────

/** For terminals where pi-tui draws kitty images itself. */
function installNativeImages(prepare: PrepareImage): () => void {
	// SAFETY: see installInlineImages.
	const proto = Image.prototype as unknown as Renderable & {
		[PATCHED]?: RenderFn;
	};
	if (proto[PATCHED]) return () => {};
	const original = proto.render as RenderFn;
	proto[PATCHED] = original;
	const queue = new ImageQueue({
		prepare,
		canSend: () => true,
		viewers: () => ["terminal"],
		allocateId: allocateImageId,
		redraw: () => tui?.requestRender(),
	});
	proto.render = function (this: Renderable, width: number) {
		// The user can turn images off in pi's settings at any time.
		if (getCapabilities().images !== "kitty") return original.call(this, width);
		return renderNative(this, queue, original, width);
	};
	const stopCapture = captureTui();
	return () => {
		stopCapture();
		proto.render = original;
		delete proto[PATCHED];
		queue.stop();
	};
}

export function installInlineImages(prepare: PrepareImage): () => void {
	const { images } = getCapabilities();
	if (images === "kitty") return installNativeImages(prepare);
	if (images || !isInTmuxSession()) return () => {};
	// SAFETY: Image declares render(width): string[]; the symbol slot is ours.
	const proto = Image.prototype as unknown as Renderable & {
		[PATCHED]?: RenderFn;
	};
	if (proto[PATCHED]) return () => {};
	const original = proto.render as RenderFn;
	proto[PATCHED] = original;
	const queue = new ImageQueue({
		prepare,
		canSend: () =>
			overriding() && isWindowVisible() && currentKittyViewers().length > 0,
		viewers: currentKittyViewers,
		allocateId: allocateImageId,
		transmit: (png, id, { columns, rows }) =>
			transmitImageWithPlaceholder(png, id, columns, rows),
		place: (id, { columns, rows }) => updatePlacement(id, columns, rows),
		// A resent image has the same lines, so only a full redraw repaints it.
		redraw: (resent) => tui?.requestRender(resent),
	});
	proto.render = function (this: Renderable, width: number) {
		// Not overriding means pi's own setting applies: either a native image
		// terminal, or a non-kitty viewer (for example, a phone over SSH), where
		// pi draws its text fallback. No delete is sent in that case, since it
		// would reach the non-kitty client too; kitty evicts unused images on its
		// own, and a kitty window that joins later gets the images it is missing.
		if (!overriding()) return original.call(this, width);
		return renderInline(this, queue, original, width);
	};

	syncCapabilities();
	const stopCapture = captureTui();
	const stopWatching = watchTmuxClients(() => {
		syncCapabilities();
		redraw();
	}, (missedSince) => {
		queue.forgetSentSince(missedSince);
		queue.resume();
	});
	return () => {
		stopWatching();
		stopCapture();
		if (saved) setCapabilities(saved);
		saved = undefined;
		proto.render = original;
		delete proto[PATCHED];
		queue.stop();
		redraw();
	};
}
