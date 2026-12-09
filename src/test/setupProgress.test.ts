import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { SetupProgress, type ProgressSink } from '../setupProgress';

interface Shown {
	reports: { message?: string; increment?: number }[];
	closed: boolean;
}

function recorder(): { shown: Shown[]; progress: SetupProgress } {
	const shown: Shown[] = [];
	const progress = new SetupProgress((task) => {
		const entry: Shown = { reports: [], closed: false };
		shown.push(entry);
		const sink: ProgressSink = { report: (value) => entry.reports.push(value) };
		// Like withProgress, hand over the sink asynchronously.
		queueMicrotask(() => void task(sink).then(() => (entry.closed = true)));
	});
	return { shown, progress };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('no notification when the host reports nothing', async () => {
	const { shown, progress } = recorder();
	assert.equal(await progress.track(async () => 'socket'), 'socket');
	assert.equal(shown.length, 0);
});

test('one notification for concurrent sockets, with download percentages as increments', async () => {
	const { shown, progress } = recorder();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const first = progress.track(async (onLine) => {
		onLine('Downloading VS Code Server abc');
		await tick();
		onLine('Downloaded 50 of 200 MB (25%)');
		onLine('Downloaded 150 of 200 MB (75%)');
		onLine('Starting VS Code Server');
		await gate;
		return 1;
	});
	const second = progress.track(async () => {
		await gate;
		return 2;
	});
	await tick();
	assert.equal(shown.length, 1);
	assert.deepEqual(shown[0].reports, [
		{ message: 'Downloading VS Code Server abc', increment: undefined },
		{ message: 'Downloaded 50 of 200 MB (25%)', increment: 25 },
		{ message: 'Downloaded 150 of 200 MB (75%)', increment: 50 },
		{ message: 'Starting VS Code Server', increment: undefined },
	]);
	assert.equal(shown[0].closed, false);
	release();
	assert.deepEqual(await Promise.all([first, second]), [1, 2]);
	await tick();
	assert.equal(shown[0].closed, true);
});

test('the notification closes when the work fails, and a later failure shows a new one', async () => {
	const { shown, progress } = recorder();
	await assert.rejects(
		progress.track(async (onLine) => {
			onLine('Downloading VS Code Server abc');
			await tick();
			throw new Error('download failed');
		}),
	);
	await tick();
	assert.equal(shown[0].closed, true);
	await progress.track(async (onLine) => {
		onLine('Starting VS Code Server');
		await tick();
	});
	await tick();
	assert.equal(shown.length, 2);
	assert.deepEqual(shown[1].reports, [{ message: 'Starting VS Code Server', increment: undefined }]);
});
