// Real Feishu mentions in the group assistant's own messages (#1529). The model writes Feishu's post syntax
// <at user_id="ou_…">Name</at> (the card form <at id=ou_…></at> is read too). Model output can be steered by what it reads, so a
// mention renders natively only for an open_id a MentionGate admits: a current member of the target group or the sender being
// answered, at most mentionLimit people per message, never `all`. Everything else is written as plain @Name text.

/** Distinct people one message may notify; further mentions become plain text. */
export const mentionLimit = 10;
const openId = /^ou_[A-Za-z0-9_-]{1,64}$/;
const openTag = /^<at\s+(?:user_id|id)\s*=([^<>]*)>$/i;
// Models writing Chinese quote the id with “…” or ‘…’, sometimes nested in ASCII quotes ("“ou_…”"): drop any mix around it.
const edgeQuotes = /^[\s"'“”‘’]+|[\s"'“”‘’]+$/g;

/**
 * The id named by an `<at user_id=…>` or `<at id=…>` open tag, or undefined for any other tag. A value that is still not a bare
 * id (another attribute, a quote inside) comes back as written: MentionGate refuses it, so it reads as @Name, never as markup.
 */
export function mentionTarget(tag: string): string | undefined {
  const m = openTag.exec(tag.trim());
  return m ? m[1]!.replace(edgeQuotes, '') : undefined;
}

/** A display name safe inside a tag or as plain text: no markup brackets, no line breaks, bounded. */
export function mentionName(value: string): string {
  return value.replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
}

/** What an unrendered mention becomes: readable text that notifies nobody. */
export function plainMention(name: string, id = ''): string {
  return '@' + (mentionName(name) || (id.toLowerCase() === 'all' ? '所有人' : '用户'));
}

/**
 * Who may be mentioned, for one message. `known` returns the best display name of an id that may be mentioned ('' when
 * unnamed) and undefined for anyone else. Counts distinct people so one message notifies at most `limit` of them.
 */
export class MentionGate {
  private readonly admitted = new Set<string>();
  /** Mentions this message wrote as plain text instead. */
  refused = 0;
  constructor(private readonly known: (id: string) => string | undefined = () => undefined, private readonly limit = mentionLimit) {}
  /** The display name to render for this mention, or undefined: write it as plain text. */
  admit(id: string): string | undefined {
    const name = openId.test(id) ? this.known(id) : undefined;
    if (name === undefined || !this.admitted.has(id) && this.admitted.size >= this.limit) { this.refused++; return undefined; }
    this.admitted.add(id);
    return name;
  }
  /** A Feishu post `md` mention, or plain text. The cached name wins over the model's. */
  post(id: string, name: string): string {
    const known = this.admit(id);
    return known === undefined ? plainMention(name, id) : `<at user_id="${id}">${mentionName(known) || mentionName(name)}</at>`;
  }
  /** A Card JSON 2.0 markdown mention (Feishu shows the person's name), or plain text. */
  card(id: string, name: string): string {
    return this.admit(id) === undefined ? plainMention(name, id) : `<at id=${id}></at>`;
  }
}

// The post mentions MentionGate.post renders; elsewhere feishuMarkdown leaves no raw tag outside code.
const renderedPost = /<at user_id="(ou_[A-Za-z0-9_-]+)">([^<]*)<\/at>/g;
/** A post chunk sent as plain text cannot carry a mention: keep the name readable. */
export function plainPostMentions(value: string): string {
  return value.replace(renderedPost, (_m, id: string, name: string) => plainMention(name, id));
}

/** The open_ids a text tries to mention, to decide whether a stale member list is worth re-reading first. */
export function mentionIds(value: string): string[] {
  return [...value.matchAll(/<at\s+(?:user_id|id)\s*=[\s"'“”‘’]*(ou_[A-Za-z0-9_-]{1,64})/gi)].map(m => m[1]!);
}
