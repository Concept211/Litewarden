// SPDX-License-Identifier: GPL-3.0-only
// Checks for the wallet form: the BIP39 word list and checksum, and a 0x private key's address. Everything runs on
// this computer; nothing is looked up online. Loaded with import() by the form only, so the popup's list stays light.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { networkOfAddress, normalizeSeed, seedWords } from '../core/wallet';

const WORDS = new Set(wordlist);
const COUNTS = [12, 15, 18, 21, 24];

export type Check = { ok: string } | { bad: string } | null;

/** The seed phrase against the standard English list. Phrases in other languages or scripts are left alone. */
export function checkSeed(seed: string): Check {
  const words = seedWords(seed);
  if (!words.length) return null;
  if (words.some((w) => /[^a-z]/.test(w))) return null;
  const i = words.findIndex((w) => !WORDS.has(w));
  if (i >= 0) return { bad: `Word ${i + 1}, "${words[i]}", isn't on the standard list.` };
  if (!COUNTS.includes(words.length)) return { bad: `Seed phrases have 12, 15, 18, 21 or 24 words. This one has ${words.length}.` };
  if (!validateMnemonic(words.join(' '), wordlist)) return { bad: "Every word is on the list, but the phrase doesn't check out. Check the order." };
  return { ok: `${words.length} words, all on the standard list` };
}

/** EIP-55: the mixed-case form of a 0x address. */
export function checksumAddress(address: string): string {
  const hex = address.replace(/^0x/i, '').toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(hex)));
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(hash.charAt(i), 16) >= 8 ? hex.charAt(i).toUpperCase() : hex.charAt(i);
  return out;
}

/** The 0x address a private key controls, or null when it isn't a valid key. */
export function evmAddressOf(privateKey: string): string | null {
  const hex = privateKey.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  try {
    const pub = secp256k1.getPublicKey(hexToBytes(hex.toLowerCase()), false).slice(1);
    return checksumAddress(bytesToHex(keccak_256(pub).slice(-20)));
  } catch {
    return null;
  }
}

/** A typo check for mixed-case 0x addresses, the way wallets do it. All-lowercase or all-uppercase has no checksum. */
export function checkEvmAddress(address: string): Check {
  const s = address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return null;
  const hex = s.slice(2);
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return null;
  return checksumAddress(s) === s ? null : { bad: "The capital letters don't match this address's checksum. Check for a typo." };
}

/** For 0x wallets: does the private key belong to the address? */
export function checkKey(privateKey: string, address: string, evm: boolean): Check {
  const k = privateKey.trim();
  if (!k || !evm) return null;
  const mine = evmAddressOf(k);
  if (!mine) return { bad: 'A 0x private key is 64 characters of 0-9 and a-f.' };
  const a = address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return null;
  return mine.toLowerCase() === a.toLowerCase() ? { ok: 'Matches the address' } : { bad: `This key belongs to ${mine.slice(0, 6)}…${mine.slice(-4)}, not this address.` };
}

/** A line that only names what's on it or under it: "Private key:", "Seed phrase", "0x wallet address -". */
const LABEL = /^[^\p{L}\p{N}]*(?:(?:my|0x|evm|the|public|private|secret|wallet|deposit|receive|seed|recovery|backup|mnemonic|address|key|phrase|words|pk)\b[^\p{L}\p{N}]*)*$/iu;

/**
 * The address, private key and seed phrase written in a note, for turning it into a wallet. Each is taken only when
 * there's exactly one clear candidate. `rest` is the notes without the lines that held nothing else; a line with
 * other words on it stays whole, so nothing the user wrote is lost. `known`: an address the note has in a field.
 */
export function walletInNotes(notes: string, known?: string | null): { address?: string; privateKey?: string; seed?: string; rest: string } {
  const lines = notes.split(/\r?\n/);
  const gone = new Set<number>();
  const only = <T extends { v: string }>(c: T[]) => (new Set(c.map((x) => x.v)).size === 1 ? c : []);
  const words = lines.flatMap((text, n) => [...text.matchAll(/[\w./+@-]+/g)].map((m) => ({ v: m[0].replace(/^[-.]+|\.+$/g, ''), n, before: text.slice(0, m.index), text })));
  // What the line calls it, or the line above when this one holds nothing else.
  const label = (w: (typeof words)[number]) => (w.before.trim() ? w.before : (lines[w.n - 1] ?? ''));

  // 0x and 64 characters is more often a key or a transaction than a Sui address, so that one has to say Sui.
  const addrs = only(words.filter((w) => networkOfAddress(w.v) && (w.v.length !== 66 || /\bsui\b/i.test(label(w)))));
  const address = addrs[0]?.v;
  const evm = [known, address].find((a) => a && /^0x.{40}$/.test(a));
  // 64 hex characters can be a transaction too: it's the key when it opens the address, or is called one and no 0x
  // address says otherwise. Same for Solana's 87 or 88 characters.
  const keys = only(
    words.filter((w) => {
      const mine = evmAddressOf(w.v);
      if (mine && evm) return mine.toLowerCase() === evm.toLowerCase();
      return (mine || /^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(w.v)) && /key|\bpk\b/i.test(label(w));
    }),
  );

  // A phrase is whole lines (after a "Seed phrase:" label): one line, or up to 24 with a few words or one on each.
  let seeds: Array<{ v: string; n: number; to: number }> = [];
  lines.forEach((text, n) => {
    let v = '';
    for (let to = n; to < Math.min(lines.length, n + 24); to++) {
      v = `${v} ${to === n ? text.replace(/^[^:]*:/, '') : lines[to]}`;
      const check = checkSeed(v);
      // Starts and ends on a word, and every number is a word's number: a PIN on the next line isn't part of it.
      const all = lines.slice(n, to + 1);
      if (!/[a-z]/i.test(all[0]!.replace(/^[^:]*:/, '')) || !/[a-z]/i.test(all[all.length - 1]!) || (v.match(/\d+/g) ?? []).some((d) => +d < 1 || +d > 24)) continue;
      if (check && 'ok' in check) seeds.push({ v: normalizeSeed(v), n, to });
    }
  });
  // Lines of a 24-word phrase can pass as a 12-word one by chance: the longest wins.
  const longest = Math.max(0, ...seeds.map((s) => s.v.split(' ').length));
  seeds = only(seeds.filter((s) => s.v.split(' ').length === longest));

  const drop = (n: number, to: number, left: string) => {
    if (!LABEL.test(left)) return;
    for (let i = n; i <= to; i++) gone.add(i);
    if (!/\p{L}/u.test(left) && n > 0 && LABEL.test(lines[n - 1]!)) gone.add(n - 1);
  };
  for (const w of [...addrs, ...keys]) drop(w.n, w.n, w.text.replace(w.v, ''));
  for (const s of seeds) drop(s.n, s.to, /^[^:]*:/.exec(lines[s.n]!)?.[0] ?? '');
  const rest = lines.filter((_, i) => !gone.has(i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { ...(address && { address }), ...(keys[0] && { privateKey: keys[0].v }), ...(seeds[0] && { seed: seeds[0].v }), rest: gone.size ? rest : notes };
}
