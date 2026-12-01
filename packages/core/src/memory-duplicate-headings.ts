/**
 * 定期の棚卸しに添える「食い違い・重複の候補」: 同じ見出しが2箇所以上に在る節を、全文書を走査して拾う。
 *
 * 追記で上書きしたつもりの古い節（撤回・訂正された判断）は、新しい節と同じ見出しで残ることが多い。
 * 見出しが一致しても中身が食い違っているとは限らないので、ここは「候補」を出すだけで、消すかどうかは
 * クローンが本文を読んで決める（`buildDistillPrompt` の指示）。
 */

import { renderListing } from './excerpt.js';
import {
  formatMemoryCharCount,
  type MemorySection,
  scanMemorySections,
} from './memory-sections.js';

// 棚卸しの的（MEMORY_TIDY_TARGETS_BUDGET）と別に締める: 候補が多い記憶で、大きさの的が押し出されないため
export const MEMORY_DUPLICATE_HEADING_BUDGET = 2_000;

interface DuplicateHeadingOccurrence {
  slug: string;
  section: MemorySection;
}

interface DuplicateHeadingGroup {
  heading: string;
  occurrences: DuplicateHeadingOccurrence[];
  withinOneDocument: boolean;
}

// 深さ（`#` の数）を見ない: 追記で足した節は元の節と深さがずれることがあり、それも同じ話題の重複だから
// NFKC と大小文字を畳む: 全角・半角や英字の大小だけが違う見出しを、別の話題として取りこぼさないため
function normalizeHeading(heading: string): string {
  return heading
    .replace(/^#{1,6}\s+/, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function collectDuplicateHeadingGroups(
  documents: readonly { slug: string; content: string }[],
): DuplicateHeadingGroup[] {
  const byHeading = new Map<string, DuplicateHeadingOccurrence[]>();
  for (const document of documents) {
    for (const section of scanMemorySections(document.content).sections) {
      const key = normalizeHeading(section.heading);
      if (key.length === 0) continue;
      const list = byHeading.get(key) ?? [];
      list.push({ slug: document.slug, section });
      byHeading.set(key, list);
    }
  }

  const groups: DuplicateHeadingGroup[] = [];
  for (const occurrences of byHeading.values()) {
    if (occurrences.length < 2) continue;
    const first = occurrences[0] as DuplicateHeadingOccurrence;
    const slugs = new Set(occurrences.map((entry) => entry.slug));
    groups.push({
      heading: first.section.heading.replace(/^#{1,6}\s+/, ''),
      occurrences,
      withinOneDocument: slugs.size < occurrences.length,
    });
  }
  // 同じ文書の中の重複を先に出す: 追記で上書きしたつもりの形はこちらで、文書をまたぐ一致（「経緯」のような汎用の見出し）より当たりやすいため
  return groups.sort((a, b) => Number(b.withinOneDocument) - Number(a.withinOneDocument));
}

// 同じ文書の中で節id まで一致する節（見出しも中身も同一）を数える: その id は memory_section_delete も move も曖昧として断るので、別の手が要ることを候補の側で名乗るため
function identicalInDocument(group: DuplicateHeadingGroup): boolean {
  const seen = new Set<string>();
  for (const entry of group.occurrences) {
    const key = `${entry.slug}\n${entry.section.id}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function renderGroup(group: DuplicateHeadingGroup): string {
  const places = group.occurrences
    .map(
      (entry) =>
        `${entry.slug} [${entry.section.id}]（${formatMemoryCharCount(entry.section.chars)} 文字）`,
    )
    .join(' / ');
  const scope = group.withinOneDocument ? '同じ文書の中に在る' : '別々の文書に在る';
  const identical = identicalInDocument(group)
    ? ' ⚠同じ文書に見出しも中身も同一の節が在る（その節id は曖昧なので節の道具では指せない）'
    : '';
  return `- 「${group.heading}」— ${scope}: ${places}${identical}`;
}

export function describeMemoryDuplicateHeadings(
  documents: readonly { slug: string; content: string }[],
): string {
  const groups = collectDuplicateHeadingGroups(documents);
  if (groups.length === 0) {
    return (
      '食い違い・重複の候補: 同じ見出しが2箇所以上に在る節は無い。' +
      '**これは「食い違いが無い」ではない** —— 見出しを変えて足した訂正は、ここでは拾えない。'
    );
  }
  const listing = renderListing(groups.map(renderGroup), {
    budget: MEMORY_DUPLICATE_HEADING_BUDGET,
    omitted: ({ rest, shown, total }) =>
      `…ほか ${rest} 組は省略（全 ${total} 組のうち ${shown} 組だけ出した。同じ文書の中の重複を先に並べてある）。`,
  });
  return (
    `食い違い・重複の候補（同じ見出しが2箇所以上に在る節。全 ${groups.length} 組）:\n${listing}\n` +
    '**見出しが同じでも中身が食い違っているとは限らない。** memory_section_read で両方を開き、' +
    '撤回・訂正された側か、同じことの重複かを確かめてから手を付けること。'
  );
}
