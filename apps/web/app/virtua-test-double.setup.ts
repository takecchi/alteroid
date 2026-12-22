import { beforeEach, vi } from 'vitest';

// 試験ファイルごとに vi.mock を書かせない: 書き忘れたファイルだけ発言が1行も描かれず、「無い」ことを確かめる試験が黙って緑になるため。
// virtua を import しない試験（node 環境のもの・packages の試験）には何も起きない（差し替えは import されたときにだけ効く）
vi.mock('virtua', () => import('./virtua-test-double'));

// 偽物を静的に import しない: この setup は repo の全試験ファイルで読まれ、静的に読むと node 環境の試験にまで React の読み込みが乗るため
beforeEach(async () => {
  if (typeof window === 'undefined') return;
  const { resetVirtuaDouble } = await import('./virtua-test-double');
  resetVirtuaDouble();
});
