import { getCapabilities, Image, setCapabilities } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clientSupportsKitty,
	decide,
	detectImageProtocol,
	ignoredClientMatcher,
	imageEpoch,
	isInTmuxSession,
	parseClients,
	recordProbeFailure,
	recordTmuxClients,
} from "../src/image-protocol.ts";
import { installInlineImages, parsePlacementSize } from "../src/inline-images.ts";

// 1×1 transparent PNG.
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/** A distinct but still valid PNG payload (one IDAT byte changed). */
const pngVariant = (n: number) => PNG.replace("A60e6kg", `A60e6k${"BCDEFGH"[n]}`);
const theme = { fallbackColor: (s: string) => s };
const PLACEHOLDER = String.fromCodePoint(0x10eeee);

const kittyLaptop = "$4\t/dev/ttys000\tkitty(0.49.2)\txterm-kitty";
const termuxPhone = "$4\t/dev/ttys005\t\txterm-256color";
const otherSession = "$9\t/dev/ttys007\t\txterm-256color";
const probe = (...clients: string[]) => ["$4", ...clients].join("\n");

describe("tmux client detection", () => {
	it("treats kitty, Ghostty, WezTerm and Rex as kitty-capable", () => {
		expect(clientSupportsKitty({ termType: "kitty(0.49.2)", termName: "xterm-kitty" })).toBe(true);
		expect(clientSupportsKitty({ termType: "ghostty 1.2", termName: "xterm-ghostty" })).toBe(true);
		expect(clientSupportsKitty({ termType: "", termName: "xterm-kitty" })).toBe(true);
		expect(clientSupportsKitty({ termType: "", termName: "xterm-256color" })).toBe(false);
	});

	it("keeps only clients viewing this pane's session", () => {
		const { clients } = parseClients(probe(kittyLaptop, otherSession));
		expect(clients).toEqual([{ termType: "kitty(0.49.2)", termName: "xterm-kitty" }]);
	});

	it("reads whether the pane's window is visible, defaulting to visible", () => {
		expect(parseClients(`$4\t0\n${kittyLaptop}`).windowActive).toBe(false);
		expect(parseClients(`$4\t1\n${kittyLaptop}`).windowActive).toBe(true);
		expect(parseClients(probe(kittyLaptop)).windowActive).toBe(true);
	});

	it("treats only $TMUX as being inside tmux, not TERM=tmux-* from an ssh hop", () => {
		const env = { TMUX: process.env.TMUX, TERM: process.env.TERM };
		delete process.env.TMUX;
		process.env.TERM = "tmux-256color";
		expect(isInTmuxSession()).toBe(false);
		process.env.TMUX = "/tmp/tmux-test,1,0";
		expect(isInTmuxSession()).toBe(true);
		if (env.TMUX === undefined) delete process.env.TMUX;
		else process.env.TMUX = env.TMUX;
		process.env.TERM = env.TERM;
	});

	it("needs every viewer to speak kitty, and keeps the last answer when nobody is attached", () => {
		const kitty = { termType: "kitty", termName: "xterm-kitty" };
		const phone = { termType: "", termName: "xterm-256color" };
		expect(decide([kitty], false)).toBe(true);
		expect(decide([kitty, phone], true)).toBe(false);
		expect(decide([], true)).toBe(true);
	});

	it("lets listed clients watch without vetoing images, but never alone", () => {
		const kitty = { termType: "kitty(0.49.2)", termName: "xterm-kitty" };
		const phone = { termType: "", termName: "xterm-256color" };
		const mac = { termType: "Apple_Terminal", termName: "xterm-256color" };
		const ignorePhone = ignoredClientMatcher("XTERM-256color");
		expect(decide([kitty, phone], false, ignorePhone)).toBe(true);
		// Only ignored clients watching: nobody can see an image, so send none.
		expect(decide([phone], true, ignorePhone)).toBe(false);
		// An unlisted non-kitty viewer still vetoes.
		const ignoreByType = ignoredClientMatcher("apple_*");
		expect(decide([kitty, mac], false, ignoreByType)).toBe(true);
		expect(decide([kitty, mac, phone], true, ignoreByType)).toBe(false);
	});

	it("parses the ignore list from comma- or space-separated termnames and termtypes", () => {
		const phone = { termType: "", termName: "xterm-256color" };
		expect(ignoredClientMatcher("")(phone)).toBe(false);
		// A bare "*" or an empty termtype never matches by accident.
		expect(ignoredClientMatcher("*")(phone)).toBe(false);
		expect(ignoredClientMatcher("screen, xterm-256color")(phone)).toBe(true);
		expect(ignoredClientMatcher("foo xterm-*")(phone)).toBe(true);
		expect(ignoredClientMatcher("xterm")(phone)).toBe(false);
	});

	it("reads PI_IMAGE_PREVIEW_IGNORE_CLIENTS when no matcher is given", () => {
		const saved = process.env.PI_IMAGE_PREVIEW_IGNORE_CLIENTS;
		const kitty = { termType: "kitty", termName: "xterm-kitty" };
		const phone = { termType: "", termName: "xterm-256color" };
		try {
			delete process.env.PI_IMAGE_PREVIEW_IGNORE_CLIENTS;
			expect(decide([kitty, phone], true)).toBe(false);
			process.env.PI_IMAGE_PREVIEW_IGNORE_CLIENTS = "xterm-256color";
			expect(decide([kitty, phone], false)).toBe(true);
		} finally {
			if (saved === undefined) delete process.env.PI_IMAGE_PREVIEW_IGNORE_CLIENTS;
			else process.env.PI_IMAGE_PREVIEW_IGNORE_CLIENTS = saved;
		}
	});
});

describe("inline images in tmux", () => {
	let uninstall: () => void;
	const writes: string[] = [];
	const prepare = vi.fn(async () => ({
		type: "image" as const,
		data: pngVariant(6),
		mimeType: "image/png",
	}));

	beforeAll(() => {
		process.env.TMUX = "/tmp/tmux-test,1,0";
		process.env.TMUX_PANE = "%1";
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		// First probe before install, so the tests never call a real tmux.
		recordTmuxClients(probe(kittyLaptop));
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			writes.push(String(chunk));
			return true;
		});
		uninstall = installInlineImages(prepare);
	});

	afterAll(() => {
		uninstall();
		vi.restoreAllMocks();
		expect(getCapabilities().images).toBeNull();
	});

	beforeEach(() => {
		writes.length = 0;
	});

	it("draws placeholders and sends the PNG through tmux passthrough for a kitty viewer", () => {
		recordTmuxClients(probe(kittyLaptop));
		expect(detectImageProtocol()).toBe("kitty");

		const lines = new Image(PNG, "image/png", theme).render(80);

		expect(lines.length).toBeGreaterThan(0);
		expect(lines.every((line) => line.includes(PLACEHOLDER))).toBe(true);
		expect(lines.some((line) => line.includes("\x1b_G"))).toBe(false);
		expect(writes.join("").startsWith("\x1bPtmux;\x1b\x1b_Ga=T,U=1,f=100,")).toBe(true);
		expect(writes.join("")).toContain(PNG);
	});

	it("tells pi images work while only kitty views, and restores pi's setting when a phone joins", () => {
		recordTmuxClients(probe(kittyLaptop));
		expect(getCapabilities().images).toBe("kitty");

		recordTmuxClients(probe(kittyLaptop, termuxPhone));
		expect(getCapabilities().images).toBeNull();

		recordTmuxClients(probe(kittyLaptop));
		expect(getCapabilities().images).toBe("kitty");
	});

	it("re-applies the override on the next viewer change after pi resets its capability cache", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		recordTmuxClients(probe(termuxPhone));
		recordTmuxClients(probe(kittyLaptop));
		expect(getCapabilities().images).toBe("kitty");
	});

	it("falls back to text and sends nothing when a phone is also viewing", () => {
		recordTmuxClients(probe(kittyLaptop, termuxPhone));
		const lines = new Image(PNG, "image/png", theme, { filename: "shot.png" }).render(80);

		expect(lines.join("")).not.toContain(PLACEHOLDER);
		expect(lines.join("")).toContain("image/png");
		expect(writes).toEqual([]);
	});

	it("re-sends an image when the viewers change back to kitty only", () => {
		recordTmuxClients(probe(kittyLaptop));
		const image = new Image(pngVariant(2), "image/png", theme);
		image.render(80);
		image.render(80);
		expect(writes.length).toBe(1);

		// kitty keeps the image, so leaving and coming back costs nothing.
		const before = imageEpoch();
		recordTmuxClients(probe(termuxPhone));
		recordTmuxClients(probe(kittyLaptop));
		expect(imageEpoch()).toBeGreaterThan(before);
		expect(image.render(80)[0]).toContain(PLACEHOLDER);
		expect(writes.length).toBe(1);
	});

	it("sends images again to a kitty window that has not received them", async () => {
		recordTmuxClients(probe(`${kittyLaptop}\t100`));
		const image = new Image(pngVariant(3), "image/png", theme);
		image.render(80);
		expect(writes.length).toBe(1);

		// Same terminal device, new tmux client: kitty was restarted.
		recordTmuxClients(probe(`${kittyLaptop}\t200`));
		image.render(80);
		await vi.waitFor(() => expect(writes.length).toBe(2));
	});

	it("shrinks a photo in the background and keeps its space meanwhile", async () => {
		recordTmuxClients(probe(kittyLaptop));
		prepare.mockClear();
		const dimensions = { widthPx: 1560, heightPx: 1464 };
		const photo = new Image("QUJD", "image/jpeg", theme, {}, dimensions);

		const loading = photo.render(80);
		expect(loading[0]).toContain("loading");
		expect(writes).toEqual([]);

		await vi.waitFor(() => expect(writes.length).toBe(1));
		const drawn = photo.render(80);
		expect(drawn.every((line) => line.includes(PLACEHOLDER))).toBe(true);
		expect(drawn.length).toBe(loading.length);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(writes[0]).toContain(pngVariant(6));

		// A new width reuses the pixels kitty has.
		photo.render(40);
		expect(writes.length).toBe(2);
		expect(writes[1]).toContain("_Ga=p,U=1,");
		expect(prepare).toHaveBeenCalledTimes(1);
	});

	it("shows text for an image that can't be converted", async () => {
		recordTmuxClients(probe(kittyLaptop));
		prepare.mockRejectedValueOnce(new Error("bad image"));
		const image = new Image("REVG", "image/jpeg", theme);
		image.render(80);
		await vi.waitFor(() => expect(image.render(80).join("")).not.toContain("loading"));
		expect(image.render(80)).toHaveLength(1);
		expect(image.render(80)[0]).toContain("image/jpeg");
		expect(writes).toEqual([]);
	});

	it("does not re-send an image pi rebuilt with the same data", () => {
		recordTmuxClients(probe(kittyLaptop));
		const first = new Image(pngVariant(0), "image/png", theme).render(80);
		const rebuilt = new Image(pngVariant(0), "image/png", theme).render(80);
		expect(writes.length).toBe(1);
		expect(rebuilt).toEqual(first);
	});

	it("re-sends after the window returns only if data went out while it was hidden", async () => {
		const visible = `$4\t1\n${kittyLaptop}`;
		const hidden = `$4\t0\n${kittyLaptop}`;
		// Start after every real transmission made by earlier tests.
		const base = Date.now() + 60_000;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const at = (ms: number) => {
				vi.setSystemTime(base + ms);
				return Date.now();
			};
			recordTmuxClients(visible, at(1000));

			const quiet = imageEpoch();
			recordTmuxClients(hidden, at(2000));
			recordTmuxClients(visible, at(3000));
			expect(imageEpoch()).toBe(quiet);

			// Sent after the last probe that saw the window: it may be lost.
			at(3500);
			new Image(pngVariant(1), "image/png", theme).render(80);
			expect(writes.length).toBe(1);
			recordTmuxClients(hidden, at(4000));

			// Known to be hidden: nothing goes out until the window returns.
			at(4500);
			new Image(pngVariant(4), "image/png", theme).render(80);
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(writes.length).toBe(1);

			recordTmuxClients(visible, at(5000));
			expect(imageEpoch()).toBe(quiet + 1);
			await vi.waitFor(() => expect(writes.length).toBe(3));
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(writes.length).toBe(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("turns images off when tmux cannot be asked, until a probe succeeds", () => {
		recordTmuxClients(probe(kittyLaptop));
		expect(getCapabilities().images).toBe("kitty");

		recordProbeFailure();
		expect(detectImageProtocol()).toBeNull();
		expect(getCapabilities().images).toBeNull();

		recordTmuxClients(probe(kittyLaptop));
		expect(getCapabilities().images).toBe("kitty");
	});

	it("reads the cell size pi-tui chose from its kitty sequence", () => {
		expect(parsePlacementSize("\x1b_Ga=T,f=100,q=2,c=40,r=12,i=7,C=1;AAAA\x1b\\")).toEqual({
			columns: 40,
			rows: 12,
		});
		expect(parsePlacementSize("[image/png 1x1]")).toBeNull();
	});
});
