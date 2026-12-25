import { getCapabilities, Image, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installInlineImages } from "../src/inline-images.ts";

// 1×1 transparent PNG.
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const theme = { fallbackColor: (s: string) => s };
const square = { widthPx: 3000, heightPx: 3000 };

describe("images pi draws itself, outside tmux", () => {
	const saved = getCapabilities();
	const prepare = vi.fn();
	const write = vi.spyOn(process.stdout, "write");
	let uninstall: () => void;

	beforeEach(() => {
		vi.stubEnv("TMUX", "");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		prepare.mockReset();
		prepare.mockResolvedValue({ type: "image", data: PNG, mimeType: "image/png" });
		write.mockClear();
		uninstall = installInlineImages(prepare);
	});

	afterEach(() => {
		uninstall();
		setCapabilities(saved);
		vi.unstubAllEnvs();
	});

	it("gives pi a small PNG made in the background, and keeps the image's space", async () => {
		const photo = new Image("QUJD", "image/jpeg", theme, {}, square);
		const loading = photo.render(80);
		expect(loading[0]).toContain("loading");

		await vi.waitFor(() => expect(photo.render(80)[0]).toContain("\x1b_Ga=T"));
		const drawn = photo.render(80);
		expect(drawn[0]).toContain(PNG);
		expect(drawn.length).toBe(loading.length);
		// The same lines mean pi doesn't upload the image again.
		photo.invalidate();
		expect(photo.render(80)).toBe(drawn);
		expect(prepare).toHaveBeenCalledTimes(1);
		// pi sends the data as part of its own frame.
		expect(write).not.toHaveBeenCalled();
	});

	it("draws a small PNG at once", () => {
		expect(new Image(PNG, "image/png", theme).render(80)[0]).toContain(PNG);
		expect(prepare).not.toHaveBeenCalled();
	});

	it("shows text for an image that can't be converted", async () => {
		prepare.mockRejectedValue(new Error("bad image"));
		const image = new Image("REVG", "image/jpeg", theme, {}, square);
		image.render(80);
		await vi.waitFor(() => expect(image.render(80)).toHaveLength(1));
		expect(image.render(80)[0]).toContain("image/jpeg");
	});

	it("leaves pi's text fallback alone when images are turned off", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const lines = new Image("R0hJ", "image/jpeg", theme, {}, square).render(80);
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("loading");
	});
});
