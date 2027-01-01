// Nicknames, which are the only thing on the board that anyone can write.

const LONGEST = 16;
const SHAPE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u;

// Words nobody should find on the page, in ROT13 so that nobody finds them here either. No list catches everything:
// README.md says how to delete a name.
const BLOCKED = ['shpx', 'phag', 'avtt', 'sntt', 'xvxr', 'anmv', 'uvgyre', 'juber', 'fyhg', 'ergneq', 'cbea', 'chffl',
  'ovgpu', 'genaal', 'chyn', 'cvmqn', 'zhvr'].map((word) =>
  word.replace(/[a-z]/g, (letter) => String.fromCharCode(((letter.charCodeAt(0) - 84) % 26) + 97)));

const LOOKS_LIKE = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g' };

function rude(name) {
  const letters = name.toLowerCase().normalize('NFD').replace(/[0-9]/g, (digit) => LOOKS_LIKE[digit] ?? '')
    .replace(/[^\p{L}]/gu, '');
  const unstretched = letters.replace(/(.)\1+/gu, '$1');
  return BLOCKED.some((word) => letters.includes(word) || unstretched.includes(word));
}

// The nickname as the board shows it, or what is wrong with it as { problem }.
export function readName(asked) {
  const name = typeof asked === 'string' ? asked.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  if (!SHAPE.test(name) || [...name].length > LONGEST) {
    return { problem: `Choose a nickname of 1 to ${LONGEST} letters and digits.` };
  }
  return rude(name) ? { problem: 'Please choose another nickname.' } : { name };
}
