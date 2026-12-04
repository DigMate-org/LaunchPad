export const githubTokenSource: string;
export class Redactor {
  readonly values: Set<string>;
  readonly publicationPattern: RegExp | undefined;
  add(value: unknown): void;
  addExact(value: unknown): void;
  text(value: string): string;
  clean<T>(value: T): T;
  contains(bytes: Buffer): boolean;
}
export function fastDecodePercent(value: string): string;
export function percentChunkOverlap(values?: Iterable<string>): number;
export function forEachPercentDecodedChunk(
  value: string,
  overlap: number,
  visitor: (decoded: string, slice: string, sliceStart: number) => boolean | void,
): void;
export function decodePercentWithMap(value: string): { decoded: string; starts: number[] | null; ends: number[] | null };
export function publicText(value: string, redactor: Pick<Redactor, 'publicationPattern'> & { values?: ReadonlySet<string> }): string;
export function publicContent<T>(value: T, redactor: Pick<Redactor, 'publicationPattern'> & { values?: ReadonlySet<string> }): T;
