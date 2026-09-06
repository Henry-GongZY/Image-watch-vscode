import * as vscode from 'vscode';

let outputChannel: vscode.OutputChannel | undefined;

export function setImageWatchOutputChannel(channel: vscode.OutputChannel): void {
    outputChannel = channel;
}

function formatValue(value: unknown): string {
    if (value instanceof Error) { return `${value.name}: ${value.message}`; }
    if (typeof value === 'string') { return value.length > 800 ? `${value.slice(0, 800)}…` : value; }
    try {
        const json = JSON.stringify(value);
        if (json) { return json.length > 800 ? `${json.slice(0, 800)}…` : json; }
    } catch {
        // Fall through to String for circular/unserializable values.
    }
    return String(value);
}

function write(level: string, message: string, details: readonly unknown[]): void {
    const suffix = details.length > 0 ? ` ${details.map(formatValue).join(' ')}` : '';
    const line = `${message}${suffix}`;
    outputChannel?.appendLine(line);
    if (level === 'error') {
        console.error(line);
    } else if (level === 'warn') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

export function imageWatchLog(message: string, ...details: unknown[]): void {
    write('info', message, details);
}

export function imageWatchWarn(message: string, ...details: unknown[]): void {
    write('warn', message, details);
}

export function imageWatchError(message: string, ...details: unknown[]): void {
    write('error', message, details);
}
