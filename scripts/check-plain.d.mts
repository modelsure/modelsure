export interface PlainHit { file: string; line: number; text: string; words: string[] }
export const NEVER: string[];
export const METHOD: string[];
export function findWords(text: string, method: boolean): string[];
export function listFiles(): string[];
export function scanFile(file: string): PlainHit[];
export function scanAll(): PlainHit[];
