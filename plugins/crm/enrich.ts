/**
 * Derivation passes over an imported archive: what is a person, who is the
 * same person twice, and which organisation they belong to.
 *
 * All three are guesses, so all three propose before they write. The evidence
 * is always the mail itself, and every pass is safe to re-run.
 */

import type { CrmStore } from "./crm-store.ts";
import { isNoReplyAddress } from "./mail-import.ts";

/**
 * Addresses that belong to no one in particular.
 *
 * Rather than a list of known relays, this is derived: an address used by more
 * than one distinct person is shared. Display-name variants for one person are
 * collapsed first. hit-reply@careers.example still arrives as "Paul Example", then
 * "Josh Example", then whoever wrote next; treating it as a person would file
 * twenty recruiters under whichever one mailed last.
 */
export function findServiceAddresses(store: CrmStore): Array<{ address: string; names: number }> {
	const rows = store.db
		.query<{ address: string; name: string }, []>(
			`SELECT DISTINCT lower(addr_from) AS address, from_name AS name
       FROM messages
       WHERE addr_from IS NOT NULL AND from_name IS NOT NULL
       ORDER BY address, name`,
		)
		.all();

	const namesByAddress = new Map<string, string[]>();
	for (const { address, name } of rows) {
		const people = namesByAddress.get(address) ?? [];
		// Mail directories routinely vary case, middle names and shortened given
		// names for one person. Count people, not literal header strings.
		if (!people.some((known) => sameDisplayPerson(known, name, address))) people.push(name);
		namesByAddress.set(address, people);
	}

	return [...namesByAddress]
		.filter(([, names]) => names.length > 1)
		.map(([address, names]) => ({ address, names: names.length }))
		.sort((a, b) => b.names - a.names || a.address.localeCompare(b.address));
}

function sameDisplayPerson(a: string, b: string, address: string): boolean {
	if (normalise(a).join(" ") === normalise(b).join(" ")) return true;
	return samePerson(a, b, address, address);
}

/**
 * Local parts that name a function rather than a person.
 *
 * talent-acquisition_ww@samplejobs.example and mlt-hiring@jobs.example are rotas,
 * not people. Whoever answers this week is not who answers next week, and a
 * contact record that claims otherwise is worse than none.
 */
const ROLE_LOCALPART =
	/(^|[._+-])(talent|acquisition|recruit\w*|hiring|hr|people|careers?|jobs|staffing|resourcing|hello|geral|info|contact|support|admin|sales|marketing|team|leaders|system|notify|notifications?|alerts?|postmaster|automated|newsletters?|news|comunicados)([._+-]|$)/i;

function isRoleAddress(address: string): boolean {
	return ROLE_LOCALPART.test(address.slice(0, address.indexOf("@")));
}

/**
 * Mark addresses that are not people as services and name them after their
 * domain, since whatever display name they last carried belongs to somebody
 * else. Three kinds qualify: an address shared by several senders, one whose
 * local part says outright that nobody reads it, and one that names a job
 * rather than a person.
 */
export function markServices(store: CrmStore): number {
	const addresses = new Set(findServiceAddresses(store).map((s) => s.address));
	for (const row of store.db.query<{ address: string }, []>("SELECT address FROM contact_addresses").all()) {
		if (isNoReplyAddress(row.address) || isRoleAddress(row.address)) addresses.add(row.address);
	}

	const update = store.db.prepare("UPDATE contacts SET kind = 'service', name = ? WHERE id = ? AND kind != 'service'");
	let changed = 0;
	const run = store.db.transaction(() => {
		for (const address of addresses) {
			const id = store.contactByAddress(address);
			if (id === null) continue;
			changed += update.run(orgNameForDomain(domainOf(address)) ?? prettify(labelOf(domainOf(address))), id).changes;
		}
	});
	run();
	return changed;
}

// --- duplicates ----------------------------------------------------------

/** Strip accents, case and punctuation. "Sara Álice" and "Sara Alice" are one. */
function normalise(name: string): string[] {
	return name
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z\s]/g, " ")
		.split(/\s+/)
		.filter(Boolean);
}

/**
 * Corporate directories append the employer to the display name — "Alex Sá,
 * ExampleCorp" — which puts the company where the surname should be. Left in,
 * every ExampleCorp employee looks like the same person.
 */
function withoutEmployer(name: string, email?: string): string {
	if (!email) return name;
	const label = labelOf(domainOf(email));
	return normalise(name)
		.filter((w) => w !== label)
		.join(" ");
}

/** Portuguese and Spanish names carry particles that are not part of the name. */
const PARTICLES = new Set(["de", "da", "do", "das", "dos", "del", "e", "y", "van", "von", "der"]);

/**
 * Words that describe a job. Stripping the employer from "ExampleCorp Talent
 * Acquisition" and "SampleCorp Talent Acquisition" leaves the same two words in both,
 * which is a department in two companies and not one person twice.
 */
const ROLE_WORDS = new Set([
	"talent",
	"acquisition",
	"recruiting",
	"recruitment",
	"recruiter",
	"recruit",
	"hiring",
	"hr",
	"people",
	"career",
	"careers",
	"jobs",
	"team",
	"staffing",
	"resourcing",
	"services",
	"support",
	"info",
	"admin",
	"no",
	"reply",
	"not",
	"do",
	"noreply",
]);

/**
 * Two names for one person?
 *
 * The surname must match. Given names must match, or one must be a prefix of
 * the other — "Steve" and "Steven", "Cat" and "Catherine" — which is the shape
 * every corporate directory produces when it disagrees with a signature.
 */
export function samePerson(a: string, b: string, aEmail?: string, bEmail?: string): boolean {
	const left = normalise(withoutEmployer(a, aEmail)).filter((w) => !PARTICLES.has(w));
	const right = normalise(withoutEmployer(b, bEmail)).filter((w) => !PARTICLES.has(w));
	if (left.length < 2 || right.length < 2) return false;
	if (left.every((w) => ROLE_WORDS.has(w)) || right.every((w) => ROLE_WORDS.has(w))) return false;
	if (left.at(-1) !== right.at(-1)) return false;
	const [x, y] = [left[0]!, right[0]!];
	return x === y || x.startsWith(y) || y.startsWith(x);
}

interface MergeCandidate {
	id: number;
	name: string;
	email: string;
	volume: number;
}

export interface MergeProposal {
	keep: { id: number; name: string; email: string };
	drop: { id: number; name: string; email: string };
	because: string;
}

/**
 * Which contacts are the same person.
 *
 * The survivor is the one at a real organisation. A corporate address is worth
 * writing to; a relay token or an applicant-tracking relay stops working
 * the moment the process it belongs to closes.
 */
export function proposeMerges(store: CrmStore): MergeProposal[] {
	const people = store.db
		.query<MergeCandidate, []>(
			`SELECT c.id, c.name, c.email,
              (SELECT COUNT(*) FROM messages m
                JOIN contact_addresses ca ON ca.contact_id = c.id
               WHERE m.addr_from = ca.address COLLATE NOCASE
                  OR instr(',' || replace(lower(COALESCE(m.addr_to, '')), ' ', '') || ',',
                           ',' || replace(lower(ca.address), ' ', '') || ',') > 0) AS volume
       FROM contacts c
       WHERE c.kind = 'person' AND c.email IS NOT NULL
       ORDER BY c.id`,
		)
		.all();

	const proposals: MergeProposal[] = [];
	const taken = new Set<number>();

	for (let i = 0; i < people.length; i++) {
		for (let j = i + 1; j < people.length; j++) {
			const a = people[i];
			const b = people[j];
			if (taken.has(b.id) || taken.has(a.id)) continue;
			if (!samePerson(a.name, b.name, a.email, b.email)) continue;

			const [keep, drop] = rank(a, b);
			taken.add(drop.id);
			proposals.push({
				keep: { id: keep.id, name: keep.name, email: keep.email },
				drop: { id: drop.id, name: drop.name, email: drop.email },
				because: isRelay(domainOf(drop.email))
					? `${drop.email} is a relay address for the same person`
					: `same name, two addresses`,
			});
		}
	}
	return proposals;
}

function rank(a: MergeCandidate, b: MergeCandidate): [MergeCandidate, MergeCandidate] {
	const score = (c: MergeCandidate) =>
		(isRelay(domainOf(c.email)) ? 0 : 4) +
		(isFreeMail(domainOf(c.email)) ? 0 : 2) +
		// Plus-addressing is a tracking token appended to a real address, so the
		// address without one is the one that will still work next year.
		(c.email.includes("+") ? 0 : 1);
	if (score(a) !== score(b)) return score(a) > score(b) ? [a, b] : [b, a];
	return a.volume >= b.volume ? [a, b] : [b, a];
}

export function applyMerges(store: CrmStore, proposals: MergeProposal[]): number {
	for (const p of proposals) store.mergeContacts(p.keep.id, p.drop.id);
	return proposals.length;
}

// --- the same mail, archived twice ---------------------------------------

interface DuplicateCandidate {
	raw_sha256: string;
	id: number;
	message_id: string | null;
	direction: string | null;
	addr_from: string | null;
	addr_to: string | null;
	subject: string;
	sent_at: string | null;
	source_file: string | null;
	body_text: string | null;
}
export interface MessageDuplicate {
	keep: {
		id: number;
		raw_sha256: string;
		message_id: string | null;
		sent_at: string | null;
		source_file: string | null;
	};
	drop: {
		id: number;
		raw_sha256: string;
		message_id: string | null;
		sent_at: string | null;
		source_file: string | null;
	};
	because: string;
}

/** Everything a mail client varies between a draft and its sent copy. */
function bodyKey(body: string | null): string {
	return (body ?? "")
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{2,}/g, "\n")
		.trim()
		.toLowerCase();
}

/**
 * Which archived messages are the same mail twice.
 *
 * Import dedupes on the sha256 of the raw bytes and on Message-ID, which is
 * exactly right for re-importing an overlapping mbox and useless for the case
 * that actually happens: a draft built here, then the copy the sender pulls out
 * of their Sent folder. Same words, different envelope, different bytes. Both
 * land.
 *
 * An identical body is not enough on its own. Automated interview reminders
 * repeat themselves word for word hours apart, and those are two real events;
 * throwing one away would erase the fact that a system chased twice. So the
 * copies must also be close together in time. A draft and its sent copy are
 * minutes apart at most.
 *
 * Text equality says nothing about attachments, so exclude messages with files.
 * Bulk mail is left out entirely. Three identical "Thanks for applying to
 * Example" acknowledgements ninety seconds apart are three applications, and no
 * amount of body comparison can tell that from one mail filed three times.
 * Machines are the senders that legitimately repeat themselves; people are not.
 *
 * The survivor is the one carrying a Message-Id: that is what a mail client
 * wrote and what a future reply will thread against.
 */
export function proposeMessageDuplicates(store: CrmStore, windowMinutes = 15): MessageDuplicate[] {
	const windowMs = windowMinutes * 60_000;
	const rows = store.db
		.query<DuplicateCandidate, []>(
			`SELECT id, raw_sha256, message_id, direction, addr_from, addr_to, subject, sent_at,
              source_file, body_text
         FROM messages
        WHERE subject IS NOT NULL AND COALESCE(is_bulk, 0) = 0 AND has_attachments = 0
        ORDER BY id`,
		)
		.all();

	const groups = new Map<string, DuplicateCandidate[]>();
	for (const r of rows) {
		const body = bodyKey(r.body_text);
		// An empty body would collapse every unparsed message into one group.
		if (!body) continue;
		const key = [
			r.direction ?? "",
			(r.addr_from ?? "").toLowerCase(),
			(r.addr_to ?? "").toLowerCase(),
			(r.subject ?? "").trim().toLowerCase(),
			body,
		].join("\u0000");
		const group = groups.get(key);
		if (group) group.push(r);
		else groups.set(key, [r]);
	}

	const stamp = (r: DuplicateCandidate): number | null => {
		if (!r.sent_at) return null;
		const t = Date.parse(r.sent_at);
		return Number.isFinite(t) ? t : null;
	};

	const slim = (r: DuplicateCandidate) => ({
		raw_sha256: r.raw_sha256,
		id: r.id,
		message_id: r.message_id ?? null,
		sent_at: r.sent_at ?? null,
		source_file: r.source_file ?? null,
	});

	const proposals: MessageDuplicate[] = [];
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const dated = group.filter((r) => stamp(r) !== null).sort((a, b) => stamp(a)! - stamp(b)!);
		const undated = group.filter((r) => stamp(r) === null);

		const clusters: DuplicateCandidate[][] = [];
		for (const row of dated) {
			const anchor = clusters.at(-1)?.[0];
			if (anchor && stamp(row)! - stamp(anchor)! <= windowMs) clusters.at(-1)!.push(row);
			else clusters.push([row]);
		}
		// Undated messages can only be matched against each other; pairing one
		// with a dated copy would be a guess.
		if (undated.length > 1) clusters.push(undated);

		for (const cluster of clusters) {
			if (cluster.length < 2) continue;
			const sorted = [...cluster].sort((a, b) => {
				// A Message-Id decides it. Otherwise keep the older row, which is the
				// one anything else already refers to.
				const idScore = (r: DuplicateCandidate) => (r.message_id ? 1 : 0);
				return idScore(b) - idScore(a) || a.id - b.id;
			});
			const [keep, ...rest] = sorted;
			for (const drop of rest) {
				const gap =
					stamp(keep) !== null && stamp(drop) !== null
						? Math.round(Math.abs(stamp(drop)! - stamp(keep)!) / 1000)
						: null;
				proposals.push({
					keep: slim(keep),
					drop: slim(drop),
					because:
						keep.message_id && !drop.message_id
							? `same body ${gap === null ? "" : `${gap}s apart `}and the survivor carries a Message-Id, so it is the copy a client actually sent`
							: `same body, sender and recipients${gap === null ? "" : ` ${gap}s apart`}, under a different envelope`,
				});
			}
		}
	}
	return proposals;
}

export function applyMessageDuplicates(store: CrmStore, proposals: MessageDuplicate[]): number {
	let dropped = 0;
	for (const p of proposals) if (store.dropMessage(p.drop.id)) dropped++;
	return dropped;
}

// --- organisations -------------------------------------------------------

const FREE_MAIL = new Set([
	"free-mail.example",
	"gmail.com",
	"googlemail.com",
	"outlook.com",
	"hotmail.com",
	"live.com",
	"msn.com",
	"icloud.com",
	"me.com",
	"mac.com",
	"yahoo.com",
	"yahoo.co.uk",
	"proton.me",
	"protonmail.com",
	"gmx.com",
	"aol.com",
	"sapo.pt",
	"clix.pt",
	"netcabo.pt",
]);

/**
 * Domains that route mail rather than employ people: relay tokens,
 * applicant-tracking systems, e-signature and bulk senders. A contact reached
 * only through one of these has no known employer, and inventing one from the
 * relay's domain would file a recruiter under "Breezy".
 */
const RELAY_PATTERNS = [
	/(^|\.)linkedin\.com$/,
	/(^|\.)myworkday\.com$/,
	/(^|\.)greenhouse(-mail)?\.io$/,
	/(^|\.)breezy-mail\.com$/,
	/(^|\.)workablemail\.com$/,
	/(^|\.)recruitee\.com$/,
	/(^|\.)ashbyhq\.com$/,
	/(^|\.)visage-mail\.com$/,
	/(^|\.)gem\.com$/,
	/(^|\.)adobesign\.com$/,
	/(^|\.)facebookmail\.com$/,
	/(^|\.)gtmail\./,
	/(^|\.)jobalerts\./,
	/(^|\.)careers?\./,
	/(^|\.)recruiting\./,
];

/**
 * Names a domain cannot spell.
 *
 * Acronyms and multi-word names do not survive the trip through DNS, and
 * "ExampleFirm" in a contact list is the sort of thing that makes you distrust
 * the whole file. Everything not listed is title-cased and left alone.
 */
const ORG_NAMES: Record<string, string> = {
	egonzehnder: "Egon Zehnder",
	kornferry: "Korn Ferry",
	odgers: "Odgers Berndtson",
	odgersberndtson: "Odgers Berndtson",
	spencerstuart: "Spencer Stuart",
	"spencer-ogden": "Spencer Ogden",
	heidrick: "Heidrick & Struggles",
	michaelpage: "Michael Page",
	robertwalters: "Robert Walters",
	augustleadership: "August Leadership",
	theupgroup: "The Up Group",
	rizerecruitment: "Rize Recruitment",
	damiagroup: "Damia Group",
	"tech-recruitment": "Tech Recruitment",
	wearetechheads: "TechHeads",
	criticalsoftware: "Critical Software",
	"critical-software": "Critical Software",
	ibm: "IBM",
	edp: "EDP",
	nvidia: "NVIDIA",
	ey: "EY",
	bcg: "BCG",
	mckinsey: "McKinsey & Company",
	cnpd: "CNPD",
	accpro: "AccPro",
	mbio: "Mercedes-Benz.io",
	tuipeople: "TUI",
	openai: "OpenAI",
	linkedin: "LinkedIn",
	successfactors: "SAP SuccessFactors",
};

/** Firms that recruit rather than hire. Worth distinguishing when you write. */
const SEARCH_FIRMS = new Set([
	"egonzehnder",
	"kornferry",
	"odgers",
	"odgersberndtson",
	"spencerstuart",
	"spencer-ogden",
	"heidrick",
	"boyden",
	"amrop",
	"hays",
	"michaelpage",
	"robertwalters",
	"augustleadership",
	"theupgroup",
	"rizerecruitment",
	"damiagroup",
	"multivision",
	"accpro",
	"standby",
	"tech-recruitment",
	"wearetechheads",
	"devsignal",
	"firaweb",
	"visage",
]);

export function domainOf(email: string): string {
	return email.slice(email.indexOf("@") + 1).toLowerCase();
}

/** "tech-recruitment.example" → "tech-recruitment", "careers.example" → … */
function labelOf(domain: string): string {
	const parts = domain.split(".");
	// Strip the public suffix, allowing for co.uk and com.br.
	const cut = parts.length > 2 && /^(co|com|org|net|gov|ac)$/.test(parts.at(-2)!) ? -2 : -1;
	return parts.slice(0, cut).at(-1) ?? domain;
}

function prettify(label: string): string {
	return label
		.split(/[-_]/)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" ");
}

export function isFreeMail(domain: string): boolean {
	return FREE_MAIL.has(domain);
}

export function isRelay(domain: string): boolean {
	return RELAY_PATTERNS.some((p) => p.test(domain));
}

function orgNameForDomain(domain: string): string | null {
	return ORG_NAMES[labelOf(domain)] ?? null;
}

export interface OrgProposal {
	domain: string;
	name: string;
	kind: "company" | "search_firm";
	contacts: number;
	members: { id: number; name: string; email: string }[];
}

/** Which organisations the archive implies, and who belongs to them. */
export function proposeOrgs(store: CrmStore): OrgProposal[] {
	const rows = store.db
		.query<OrgProposal["members"][number], []>(
			`SELECT id, name, email FROM contacts
       WHERE kind = 'person' AND email IS NOT NULL AND org_id IS NULL ORDER BY id`,
		)
		.all();

	const byDomain = new Map<string, OrgProposal["members"]>();
	for (const row of rows) {
		const domain = domainOf(row.email);
		if (!domain || isFreeMail(domain) || isRelay(domain)) continue;
		const group = byDomain.get(domain);
		if (group) group.push(row);
		else byDomain.set(domain, [row]);
	}

	return [...byDomain.entries()]
		.map(([domain, members]) => ({
			domain,
			name: orgNameForDomain(domain) ?? prettify(labelOf(domain)),
			kind: SEARCH_FIRMS.has(labelOf(domain)) ? ("search_firm" as const) : ("company" as const),
			contacts: members.length,
			members,
		}))
		.sort((a, b) => b.contacts - a.contacts || a.name.localeCompare(b.name) || a.domain.localeCompare(b.domain));
}

export function applyOrgs(store: CrmStore, proposals: OrgProposal[]): number {
	let linked = 0;
	const run = store.db.transaction(() => {
		const lookup = store.db.query<{ id: number }, [string]>("SELECT id FROM orgs WHERE name = ? COLLATE NOCASE");
		const link = store.db.prepare(
			"UPDATE contacts SET org_id = ? WHERE id = ? AND org_id IS NULL AND kind = 'person' AND email = ?",
		);
		for (const p of proposals) {
			// An inference may link to an existing organisation, but must not overwrite its curated fields.
			const orgId = lookup.get(p.name)?.id ?? store.upsertOrg(p.name, p.kind, { domain: p.domain });
			for (const member of p.members) linked += link.run(orgId, member.id, member.email).changes;
		}
	});
	run();
	return linked;
}
