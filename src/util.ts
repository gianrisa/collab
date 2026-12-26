import type { HistoryItem } from './types.js';

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Terminal columns for one Unicode code point (wide CJK/emoji = 2, combining = 0). */
function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks and zero-width characters.
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) ||
    cp === 0x05bf ||
    cp === 0x05c1 ||
    cp === 0x05c2 ||
    cp === 0x05c4 ||
    cp === 0x05c5 ||
    cp === 0x05c7 ||
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06dc) ||
    (cp >= 0x06df && cp <= 0x06e4) ||
    (cp >= 0x06e7 && cp <= 0x06e8) ||
    (cp >= 0x06ea && cp <= 0x06ed) ||
    (cp >= 0x0711 && cp <= 0x0711) ||
    (cp >= 0x0730 && cp <= 0x074a) ||
    (cp >= 0x07a6 && cp <= 0x07b0) ||
    (cp >= 0x07eb && cp <= 0x07f3) ||
    (cp >= 0x0816 && cp <= 0x082d) ||
    (cp >= 0x0859 && cp <= 0x085b) ||
    (cp >= 0x08d3 && cp <= 0x0902) ||
    (cp >= 0x093a && cp <= 0x093a) ||
    (cp >= 0x093c && cp <= 0x093c) ||
    (cp >= 0x0941 && cp <= 0x0948) ||
    (cp >= 0x094d && cp <= 0x094d) ||
    (cp >= 0x0951 && cp <= 0x0957) ||
    (cp >= 0x0962 && cp <= 0x0963) ||
    (cp >= 0x0981 && cp <= 0x0981) ||
    (cp >= 0x09bc && cp <= 0x09bc) ||
    (cp >= 0x09c1 && cp <= 0x09c4) ||
    (cp >= 0x09cd && cp <= 0x09cd) ||
    (cp >= 0x0a01 && cp <= 0x0a02) ||
    (cp >= 0x0a3c && cp <= 0x0a51) ||
    (cp >= 0x0a70 && cp <= 0x0a71) ||
    (cp >= 0x0a75 && cp <= 0x0a75) ||
    (cp >= 0x0abc && cp <= 0x0abc) ||
    (cp >= 0x0ac1 && cp <= 0x0ac8) ||
    (cp >= 0x0acd && cp <= 0x0acd) ||
    (cp >= 0x0b3c && cp <= 0x0b3c) ||
    (cp >= 0x0b3f && cp <= 0x0b3f) ||
    (cp >= 0x0b41 && cp <= 0x0b44) ||
    (cp >= 0x0b4d && cp <= 0x0b4d) ||
    (cp >= 0x0bc0 && cp <= 0x0bc0) ||
    (cp >= 0x0bcd && cp <= 0x0bcd) ||
    (cp >= 0x0c3e && cp <= 0x0c40) ||
    (cp >= 0x0c46 && cp <= 0x0c48) ||
    (cp >= 0x0c4a && cp <= 0x0c4d) ||
    (cp >= 0x0c55 && cp <= 0x0c56) ||
    (cp >= 0x0cbc && cp <= 0x0cbc) ||
    (cp >= 0x0cbf && cp <= 0x0cbf) ||
    (cp >= 0x0cc6 && cp <= 0x0cc6) ||
    (cp >= 0x0ccc && cp <= 0x0ccd) ||
    (cp >= 0x0d41 && cp <= 0x0d44) ||
    (cp >= 0x0d4d && cp <= 0x0d4d) ||
    (cp >= 0x0dca && cp <= 0x0dca) ||
    (cp >= 0x0dd2 && cp <= 0x0dd4) ||
    (cp >= 0x0dd6 && cp <= 0x0dd6) ||
    (cp >= 0x0e31 && cp <= 0x0e31) ||
    (cp >= 0x0e34 && cp <= 0x0e3a) ||
    (cp >= 0x0e47 && cp <= 0x0e4e) ||
    (cp >= 0x0eb1 && cp <= 0x0eb1) ||
    (cp >= 0x0eb4 && cp <= 0x0ebc) ||
    (cp >= 0x0ec8 && cp <= 0x0ecd) ||
    (cp >= 0x0f18 && cp <= 0x0f19) ||
    (cp >= 0x0f35 && cp <= 0x0f35) ||
    (cp >= 0x0f37 && cp <= 0x0f37) ||
    (cp >= 0x0f39 && cp <= 0x0f39) ||
    (cp >= 0x0f71 && cp <= 0x0f7e) ||
    (cp >= 0x0f80 && cp <= 0x0f84) ||
    (cp >= 0x0f86 && cp <= 0x0f87) ||
    (cp >= 0x0f8d && cp <= 0x0fbc) ||
    (cp >= 0x0fc6 && cp <= 0x0fc6) ||
    (cp >= 0x102d && cp <= 0x1030) ||
    (cp >= 0x1032 && cp <= 0x1037) ||
    (cp >= 0x1039 && cp <= 0x103a) ||
    (cp >= 0x103d && cp <= 0x103e) ||
    (cp >= 0x1058 && cp <= 0x1059) ||
    (cp >= 0x105e && cp <= 0x1060) ||
    (cp >= 0x1071 && cp <= 0x1074) ||
    (cp >= 0x1082 && cp <= 0x1082) ||
    (cp >= 0x1085 && cp <= 0x1086) ||
    (cp >= 0x108d && cp <= 0x108d) ||
    (cp >= 0x109d && cp <= 0x109d) ||
    (cp >= 0x135d && cp <= 0x135f) ||
    (cp >= 0x1712 && cp <= 0x1714) ||
    (cp >= 0x1732 && cp <= 0x1734) ||
    (cp >= 0x1752 && cp <= 0x1753) ||
    (cp >= 0x1772 && cp <= 0x1773) ||
    (cp >= 0x17b4 && cp <= 0x17b5) ||
    (cp >= 0x17b7 && cp <= 0x17bd) ||
    (cp >= 0x17c6 && cp <= 0x17c6) ||
    (cp >= 0x17c9 && cp <= 0x17d3) ||
    (cp >= 0x17dd && cp <= 0x17dd) ||
    (cp >= 0x180b && cp <= 0x180d) ||
    (cp >= 0x1885 && cp <= 0x1886) ||
    (cp >= 0x18a9 && cp <= 0x18a9) ||
    (cp >= 0x1920 && cp <= 0x1922) ||
    (cp >= 0x1927 && cp <= 0x1928) ||
    (cp >= 0x1932 && cp <= 0x1932) ||
    (cp >= 0x1939 && cp <= 0x193b) ||
    (cp >= 0x1a17 && cp <= 0x1a18) ||
    (cp >= 0x1a1b && cp <= 0x1a1b) ||
    (cp >= 0x1a56 && cp <= 0x1a56) ||
    (cp >= 0x1a58 && cp <= 0x1a5e) ||
    (cp >= 0x1a60 && cp <= 0x1a60) ||
    (cp >= 0x1a62 && cp <= 0x1a62) ||
    (cp >= 0x1a65 && cp <= 0x1a6c) ||
    (cp >= 0x1a73 && cp <= 0x1a7c) ||
    (cp >= 0x1a7f && cp <= 0x1a7f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1b00 && cp <= 0x1b03) ||
    (cp >= 0x1b34 && cp <= 0x1b34) ||
    (cp >= 0x1b36 && cp <= 0x1b3a) ||
    (cp >= 0x1b3c && cp <= 0x1b3c) ||
    (cp >= 0x1b42 && cp <= 0x1b42) ||
    (cp >= 0x1b6b && cp <= 0x1b73) ||
    (cp >= 0x1b80 && cp <= 0x1b81) ||
    (cp >= 0x1ba2 && cp <= 0x1ba5) ||
    (cp >= 0x1ba8 && cp <= 0x1ba9) ||
    (cp >= 0x1bab && cp <= 0x1bad) ||
    (cp >= 0x1be6 && cp <= 0x1be6) ||
    (cp >= 0x1be8 && cp <= 0x1be9) ||
    (cp >= 0x1bed && cp <= 0x1bed) ||
    (cp >= 0x1bef && cp <= 0x1bf1) ||
    (cp >= 0x1c2c && cp <= 0x1c33) ||
    (cp >= 0x1c36 && cp <= 0x1c37) ||
    (cp >= 0x1cd0 && cp <= 0x1cd2) ||
    (cp >= 0x1cd4 && cp <= 0x1ce0) ||
    (cp >= 0x1ce2 && cp <= 0x1ce8) ||
    (cp >= 0x1ced && cp <= 0x1ced) ||
    (cp >= 0x1cf4 && cp <= 0x1cf4) ||
    (cp >= 0x1cf8 && cp <= 0x1cf9) ||
    (cp >= 0x1dc0 && cp <= 0x1df9) ||
    (cp >= 0x1dfb && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20f0) ||
    (cp >= 0x2cef && cp <= 0x2cf1) ||
    (cp >= 0x2d7f && cp <= 0x2d7f) ||
    (cp >= 0x2de0 && cp <= 0x2dff) ||
    (cp >= 0x302a && cp <= 0x302d) ||
    (cp >= 0x3099 && cp <= 0x309a) ||
    (cp >= 0xa66f && cp <= 0xa672) ||
    (cp >= 0xa674 && cp <= 0xa67d) ||
    (cp >= 0xa69e && cp <= 0xa69f) ||
    (cp >= 0xa6f0 && cp <= 0xa6f1) ||
    (cp >= 0xa802 && cp <= 0xa802) ||
    (cp >= 0xa806 && cp <= 0xa806) ||
    (cp >= 0xa80b && cp <= 0xa80b) ||
    (cp >= 0xa825 && cp <= 0xa826) ||
    (cp >= 0xa8c4 && cp <= 0xa8c5) ||
    (cp >= 0xa8e0 && cp <= 0xa8f1) ||
    (cp >= 0xa926 && cp <= 0xa92d) ||
    (cp >= 0xa947 && cp <= 0xa951) ||
    (cp >= 0xa980 && cp <= 0xa982) ||
    (cp >= 0xa9b3 && cp <= 0xa9b3) ||
    (cp >= 0xa9b6 && cp <= 0xa9b9) ||
    (cp >= 0xa9bc && cp <= 0xa9bc) ||
    (cp >= 0xa9e5 && cp <= 0xa9e5) ||
    (cp >= 0xaa29 && cp <= 0xaa2e) ||
    (cp >= 0xaa31 && cp <= 0xaa32) ||
    (cp >= 0xaa35 && cp <= 0xaa36) ||
    (cp >= 0xaa43 && cp <= 0xaa43) ||
    (cp >= 0xaa4c && cp <= 0xaa4c) ||
    (cp >= 0xaa7c && cp <= 0xaa7c) ||
    (cp >= 0xaab0 && cp <= 0xaab0) ||
    (cp >= 0xaab2 && cp <= 0xaab4) ||
    (cp >= 0xaab7 && cp <= 0xaab8) ||
    (cp >= 0xaabe && cp <= 0xaabf) ||
    (cp >= 0xaac1 && cp <= 0xaac1) ||
    (cp >= 0xaaec && cp <= 0xaaed) ||
    (cp >= 0xaaf6 && cp <= 0xaaf6) ||
    (cp >= 0xabe5 && cp <= 0xabe5) ||
    (cp >= 0xabe8 && cp <= 0xabe8) ||
    (cp >= 0xabed && cp <= 0xabed) ||
    (cp >= 0xfb1e && cp <= 0xfb1e) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xfeff && cp <= 0xfeff) ||
    (cp >= 0x101fd && cp <= 0x101fd) ||
    (cp >= 0x102e0 && cp <= 0x102e0) ||
    (cp >= 0x10376 && cp <= 0x1037a) ||
    (cp >= 0x10a01 && cp <= 0x10a03) ||
    (cp >= 0x10a05 && cp <= 0x10a06) ||
    (cp >= 0x10a0c && cp <= 0x10a0f) ||
    (cp >= 0x10a38 && cp <= 0x10a3a) ||
    (cp >= 0x10a3f && cp <= 0x10a3f) ||
    (cp >= 0x10ae5 && cp <= 0x10ae6) ||
    (cp >= 0x11001 && cp <= 0x11001) ||
    (cp >= 0x11038 && cp <= 0x11046) ||
    (cp >= 0x1107f && cp <= 0x11081) ||
    (cp >= 0x110b3 && cp <= 0x110b6) ||
    (cp >= 0x110b9 && cp <= 0x110ba) ||
    (cp >= 0x11100 && cp <= 0x11102) ||
    (cp >= 0x11127 && cp <= 0x1112b) ||
    (cp >= 0x1112d && cp <= 0x11134) ||
    (cp >= 0x11173 && cp <= 0x11173) ||
    (cp >= 0x11180 && cp <= 0x11181) ||
    (cp >= 0x111b6 && cp <= 0x111be) ||
    (cp >= 0x111ca && cp <= 0x111cc) ||
    (cp >= 0x1122f && cp <= 0x11231) ||
    (cp >= 0x11234 && cp <= 0x11234) ||
    (cp >= 0x11236 && cp <= 0x11237) ||
    (cp >= 0x1123e && cp <= 0x1123e) ||
    (cp >= 0x112df && cp <= 0x112df) ||
    (cp >= 0x112e3 && cp <= 0x112ea) ||
    (cp >= 0x11300 && cp <= 0x11301) ||
    (cp >= 0x1133c && cp <= 0x1133c) ||
    (cp >= 0x11340 && cp <= 0x11340) ||
    (cp >= 0x11366 && cp <= 0x1136c) ||
    (cp >= 0x11370 && cp <= 0x11374) ||
    (cp >= 0x11438 && cp <= 0x1143f) ||
    (cp >= 0x11442 && cp <= 0x11444) ||
    (cp >= 0x11446 && cp <= 0x11446) ||
    (cp >= 0x1145e && cp <= 0x1145e) ||
    (cp >= 0x114b3 && cp <= 0x114b8) ||
    (cp >= 0x114ba && cp <= 0x114ba) ||
    (cp >= 0x114bf && cp <= 0x114c0) ||
    (cp >= 0x114c2 && cp <= 0x114c3) ||
    (cp >= 0x115b2 && cp <= 0x115b5) ||
    (cp >= 0x115bc && cp <= 0x115bd) ||
    (cp >= 0x115bf && cp <= 0x115c0) ||
    (cp >= 0x115dc && cp <= 0x115dd) ||
    (cp >= 0x11633 && cp <= 0x1163a) ||
    (cp >= 0x1163d && cp <= 0x1163d) ||
    (cp >= 0x1163f && cp <= 0x11640) ||
    (cp >= 0x116ab && cp <= 0x116ab) ||
    (cp >= 0x116ad && cp <= 0x116ad) ||
    (cp >= 0x116b0 && cp <= 0x116b5) ||
    (cp >= 0x116b7 && cp <= 0x116b7) ||
    (cp >= 0x1171d && cp <= 0x1171f) ||
    (cp >= 0x11722 && cp <= 0x11725) ||
    (cp >= 0x11727 && cp <= 0x1172b) ||
    (cp >= 0x11a01 && cp <= 0x11a06) ||
    (cp >= 0x11a09 && cp <= 0x11a0a) ||
    (cp >= 0x11a33 && cp <= 0x11a38) ||
    (cp >= 0x11a3b && cp <= 0x11a3e) ||
    (cp >= 0x11a47 && cp <= 0x11a47) ||
    (cp >= 0x11a51 && cp <= 0x11a56) ||
    (cp >= 0x11a59 && cp <= 0x11a5b) ||
    (cp >= 0x11a8a && cp <= 0x11a96) ||
    (cp >= 0x11a98 && cp <= 0x11a99) ||
    (cp >= 0x11c30 && cp <= 0x11c36) ||
    (cp >= 0x11c38 && cp <= 0x11c3d) ||
    (cp >= 0x11c3f && cp <= 0x11c3f) ||
    (cp >= 0x11c92 && cp <= 0x11ca7) ||
    (cp >= 0x11caa && cp <= 0x11cb0) ||
    (cp >= 0x11cb2 && cp <= 0x11cb3) ||
    (cp >= 0x11cb5 && cp <= 0x11cb6) ||
    (cp >= 0x11d31 && cp <= 0x11d36) ||
    (cp >= 0x11d3a && cp <= 0x11d3a) ||
    (cp >= 0x11d3c && cp <= 0x11d3d) ||
    (cp >= 0x11d3f && cp <= 0x11d45) ||
    (cp >= 0x11d47 && cp <= 0x11d47) ||
    (cp >= 0x16af0 && cp <= 0x16af4) ||
    (cp >= 0x16b30 && cp <= 0x16b36) ||
    (cp >= 0x16f8f && cp <= 0x16f92) ||
    (cp >= 0x1bc9d && cp <= 0x1bc9e) ||
    (cp >= 0x1d167 && cp <= 0x1d169) ||
    (cp >= 0x1d17b && cp <= 0x1d182) ||
    (cp >= 0x1d185 && cp <= 0x1d18b) ||
    (cp >= 0x1d1aa && cp <= 0x1d1ad) ||
    (cp >= 0x1d242 && cp <= 0x1d244) ||
    (cp >= 0x1da00 && cp <= 0x1da36) ||
    (cp >= 0x1da3b && cp <= 0x1da6c) ||
    (cp >= 0x1da75 && cp <= 0x1da75) ||
    (cp >= 0x1da84 && cp <= 0x1da84) ||
    (cp >= 0x1da9b && cp <= 0x1da9f) ||
    (cp >= 0x1daa1 && cp <= 0x1daaf) ||
    (cp >= 0x1e000 && cp <= 0x1e006) ||
    (cp >= 0x1e008 && cp <= 0x1e018) ||
    (cp >= 0x1e01b && cp <= 0x1e021) ||
    (cp >= 0x1e023 && cp <= 0x1e024) ||
    (cp >= 0x1e026 && cp <= 0x1e02a) ||
    (cp >= 0x1e8d0 && cp <= 0x1e8d6) ||
    (cp >= 0x1e944 && cp <= 0x1e94a) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  ) {
    return 0;
  }
  // East Asian wide and emoji.
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    (cp >= 0x16ff0 && cp <= 0x16ff1) ||
    (cp >= 0x17000 && cp <= 0x187f7) ||
    (cp >= 0x18800 && cp <= 0x18cd5) ||
    (cp >= 0x18d00 && cp <= 0x18d08) ||
    (cp >= 0x1b000 && cp <= 0x1b2fb) ||
    (cp >= 0x1f004 && cp <= 0x1f004) ||
    (cp >= 0x1f0cf && cp <= 0x1f0cf) ||
    (cp >= 0x1f18e && cp <= 0x1f18e) ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f7e0 && cp <= 0x1f7eb) ||
    (cp >= 0x1f90c && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Width in terminal columns of the first code point of `char`. */
export function charWidth(char: string): number {
  const cp = char.codePointAt(0);
  return cp === undefined ? 0 : codePointWidth(cp);
}

/** Terminal column count of `text`; tabs advance to the next 4-column stop. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === '\t') {
      width += 4 - (width % 4);
    } else {
      width += charWidth(ch);
    }
  }
  return width;
}

/** Expand tabs to spaces (4-column stops) except for line breaks. */
export function expandTabs(text: string, tabSize = 4): string {
  if (!text.includes('\t')) return text;
  let out = '';
  let col = 0;
  for (const ch of text) {
    if (ch === '\n') {
      out += ch;
      col = 0;
    } else if (ch === '\r') {
      out += ch;
    } else if (ch === '\t') {
      const n = tabSize - (col % tabSize);
      out += ' '.repeat(n);
      col += n;
    } else {
      out += ch;
      col += charWidth(ch);
    }
  }
  return out;
}

/** Longest prefix of `text` whose display width fits in `maxWidth`, and its width. */
export function takeByWidth(text: string, maxWidth: number): { text: string; width: number } {
  let out = '';
  let width = 0;
  for (const ch of text) {
    const w = ch === '\t' ? 4 - (width % 4) : charWidth(ch);
    if (width + w > maxWidth) break;
    out += ch;
    width += w;
  }
  return { text: out, width };
}

export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** Format one room entry for relay to a model. Continuation lines are indented so
 *  text inside a peer's message cannot start a line with a fake `[speaker]:` label. */
export function formatHistoryItem(item: HistoryItem): string {
  const lines = String(item.text ?? '').split(/\r\n|\r|\n/);
  const first = lines.shift() ?? '';
  const header = first ? `[${item.label}]: ${first}` : `[${item.label}]:`;
  return [header, ...lines.map((line) => `  ${line}`)].join('\n');
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

/** One-line summary of a tool call, used in the chat, agent history, and approvals. */
export function summarizeTool(name: string, input: unknown): string {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const lower = name.toLowerCase();
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'bash' || lower === 'shell') {
    const cmd = str(obj.command) ?? str(obj.cmd) ?? '';
    return `run: ${oneLine(cmd, 300)}`;
  }
  const filePath = str(obj.file_path) ?? str(obj.path) ?? str(obj.filePath) ?? str(obj.notebook_path);
  if (filePath) return `${lower} ${filePath}`;
  if (lower === 'askuserquestion' || lower === 'ask') {
    const questions = Array.isArray(obj.questions) ? (obj.questions as any[]) : [];
    const first = questions[0]?.question ?? obj.question;
    if (typeof first === 'string') return `ask: ${oneLine(first, 160)}`;
  }
  if (lower === 'glob' || lower === 'grep' || lower === 'search') {
    const pattern = str(obj.pattern) ?? str(obj.query) ?? str(obj.regex);
    if (pattern) return `${lower} ${pattern}`;
  }
  if (lower === 'webfetch' || lower === 'websearch') {
    const q = str(obj.url) ?? str(obj.query);
    if (q) return `${lower} ${q}`;
  }
  if (lower === 'task' || lower === 'agent') {
    const d = str(obj.description) ?? str(obj.prompt);
    if (d) return `${lower}: ${oneLine(d, 120)}`;
  }
  let body = '';
  try {
    body = JSON.stringify(obj);
  } catch {
    body = '';
  }
  return body && body !== '{}' ? `${lower} ${oneLine(body, 160)}` : lower;
}

/**
 * Approval summary shown to the owner. Commands and file paths are shown in
 * full (no truncation) so the owner knows exactly what is being approved.
 */
export function summarizeApproval(name: string, input: unknown): string {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const lower = name.toLowerCase();
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'bash' || lower === 'shell') {
    const cmd = str(obj.command) ?? str(obj.cmd);
    if (cmd !== undefined) {
      const lines = [`run: ${cmd.replace(/\s+$/, '')}`];
      if (obj.run_in_background === true) lines.push('(runs in the background: run_in_background)');
      if (obj.dangerouslyDisableSandbox === true) {
        lines.push('(!) SANDBOX DISABLED: dangerouslyDisableSandbox');
      }
      return lines.join('\n');
    }
  }
  const filePath = str(obj.file_path) ?? str(obj.path) ?? str(obj.filePath) ?? str(obj.notebook_path);
  if (filePath) {
    const editMode = str(obj.edit_mode);
    const header = `${lower} ${filePath}${editMode ? ` (edit_mode: ${editMode})` : ''}`;
    const preview = editPreview(lower, obj);
    return preview === null ? header : `${header}\n${preview}`;
  }
  if (lower === 'askuserquestion' || lower === 'ask') {
    const questions = Array.isArray(obj.questions) ? (obj.questions as any[]) : [];
    const first = questions[0]?.question ?? obj.question;
    if (typeof first === 'string') return `ask: ${first}`;
  }
  // Unknown (often MCP) tools: show the full input, never truncated.
  let body = '';
  try {
    body = JSON.stringify(obj);
  } catch {
    body = '';
  }
  return body && body !== '{}' ? `${lower} ${body}` : lower;
}

const EDIT_SIDE_CHAR_BUDGET = 200;
const EDIT_SIDE_ROW_BUDGET = 5;
const WRITE_CHAR_BUDGET = 400;
const WRITE_ROW_BUDGET = 10;

function editPreview(lower: string, obj: Record<string, unknown>): string | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (lower === 'edit' || lower === 'multiedit' || lower === 'str_replace' || lower === 'replace') {
    const oldParts: string[] = [];
    const nextParts: string[] = [];
    if (Array.isArray(obj.edits)) {
      for (const raw of obj.edits) {
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as Record<string, unknown>;
        const old = str(e.old_string) ?? str(e.old_str) ?? str(e.oldString);
        const next = str(e.new_string) ?? str(e.new_str) ?? str(e.newString);
        if (old) oldParts.push(old);
        if (next) nextParts.push(next);
      }
    } else {
      const old = str(obj.old_string) ?? str(obj.old_str) ?? str(obj.oldString);
      const next =
        str(obj.new_string) ??
        str(obj.new_str) ??
        str(obj.newString) ??
        str(obj.content);
      if (old) oldParts.push(old);
      if (next) nextParts.push(next);
    }
    if (oldParts.length === 0 && nextParts.length === 0) return null;
    const lines = [
      ...capPreviewSide(
        oldParts.join('\n'),
        '- ',
        EDIT_SIDE_CHAR_BUDGET,
        EDIT_SIDE_ROW_BUDGET,
      ),
      ...capPreviewSide(
        nextParts.join('\n'),
        '+ ',
        EDIT_SIDE_CHAR_BUDGET,
        EDIT_SIDE_ROW_BUDGET,
      ),
    ];
    if (lines.length === 0) return null;
    return lines.join('\n');
  }
  if (lower === 'write' || lower === 'create' || lower === 'notebookedit') {
    const content = str(obj.content) ?? str(obj.new_source) ?? str(obj.newSource) ?? str(obj.source);
    if (content === undefined) return null;
    const lines = capPreviewSide(content, '+ ', WRITE_CHAR_BUDGET, WRITE_ROW_BUDGET);
    return lines.length === 0 ? null : lines.join('\n');
  }
  return null;
}

/**
 * Render one side of an edit preview within a character budget and a row
 * budget. A note reports how many characters/lines were left out so a huge
 * old_string cannot hide the new text and a huge file cannot flood the screen.
 */
function capPreviewSide(
  text: string,
  prefix: string,
  maxChars: number,
  maxRows: number,
): string[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/);
  const totalChars = rawLines.reduce((n, line) => n + line.length, 0);
  const out: string[] = [];
  let shownChars = 0;
  let shownRows = 0;
  let shownLines = 0;
  for (const raw of rawLines) {
    if (shownRows >= maxRows) break;
    const remaining = maxChars - shownChars;
    if (remaining <= 0) break;
    const line = raw.length > remaining ? raw.slice(0, remaining) : raw;
    out.push(`${prefix}${line}`);
    shownRows += 1;
    shownLines += 1;
    shownChars += line.length;
    if (line.length < raw.length) break;
  }
  const hiddenChars = totalChars - shownChars;
  const hiddenLines = rawLines.length - shownLines;
  if (hiddenChars > 0 || hiddenLines > 0) {
    const parts: string[] = [];
    if (hiddenChars > 0) {
      parts.push(`${hiddenChars} more character${hiddenChars === 1 ? '' : 's'} hidden`);
    }
    if (hiddenLines > 0) {
      parts.push(`${hiddenLines} more line${hiddenLines === 1 ? '' : 's'} hidden`);
    }
    out.push(`… (${parts.join(', ')})`);
  }
  return out;
}

function normalizeTagLine(line: string): string {
  let s = line.trim();
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/^[`*_]+/, '').replace(/[`*_]+$/, '').trim();
    s = s.replace(/[.,;:!?]+$/, '').trim();
    if (s === before) break;
  }
  return s;
}

export function parseAgreementTag(text: string): { text: string; mark: 'agree' | 'continue' } {
  const lines = text.split(/\r?\n/);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== '') {
      last = i;
      break;
    }
  }
  let mark: 'agree' | 'continue' = 'continue';
  if (last >= 0) {
    const tag = normalizeTagLine(lines[last]).toLowerCase();
    if (tag === '[agree]' || tag === '[continue]') {
      mark = tag === '[agree]' ? 'agree' : 'continue';
      lines.splice(last, 1);
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    }
  }
  return { text: lines.join('\n').replace(/\s+$/, ''), mark };
}
