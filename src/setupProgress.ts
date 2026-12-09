// Shows what the host reports while it prepares a VS Code Server (download, start) as one
// progress notification, however many server sockets are opening at the time.

/** The part of vscode.Progress used here. */
export interface ProgressSink {
	report(value: { message?: string; increment?: number }): void;
}

/**
 * Starts showing progress: calls task with a sink, and keeps the notification open until
 * the promise task returns settles (vscode.window.withProgress fits).
 */
export type ShowProgress = (task: (progress: ProgressSink) => Promise<void>) => void;

// The agent reports downloads as "Downloaded 152 of 221 MB (68%)".
const PERCENT_PATTERN = /\((\d{1,3})%\)\s*$/;

export class SetupProgress {
	private pending = 0;
	private sink: ProgressSink | undefined;
	private close: (() => void) | undefined;
	private latest = '';
	private percent = 0;

	constructor(private readonly show: ShowProgress) {}

	/**
	 * Runs work, which opens one server socket, passing it the callback for host output.
	 * The notification appears with the first line and closes when no work is left.
	 */
	async track<T>(work: (onLine: (line: string) => void) => Promise<T>): Promise<T> {
		this.pending++;
		try {
			return await work((line) => this.line(line));
		} finally {
			this.pending--;
			if (this.pending === 0) {
				this.finish();
			}
		}
	}

	private line(line: string): void {
		this.latest = line;
		if (this.sink) {
			this.report(line);
			return;
		}
		if (this.close) {
			// Shown, but the sink has not arrived yet: it reports the latest line then.
			return;
		}
		const closed = new Promise<void>((resolve) => (this.close = resolve));
		this.show((sink) => {
			if (this.close === undefined) {
				// Finished before the notification could be shown.
				return Promise.resolve();
			}
			this.sink = sink;
			this.report(this.latest);
			return closed;
		});
	}

	private report(line: string): void {
		const match = PERCENT_PATTERN.exec(line);
		let increment: number | undefined;
		if (match) {
			const percent = Math.min(Number(match[1]), 100);
			if (percent > this.percent) {
				increment = percent - this.percent;
				this.percent = percent;
			}
		}
		this.sink?.report({ message: line, increment });
	}

	private finish(): void {
		this.close?.();
		this.close = undefined;
		this.sink = undefined;
		this.latest = '';
		this.percent = 0;
	}
}
