// Unlocks a client's contact on a requirement page.
// The site renames its buttons now and then ("Chat with client" became "Connect with <name> 5 Stars"),
// so buttons are recognised by what they do, never by one exact text:
//   - the first button names a Stars price and/or a contact word;
//   - the confirm button is one that APPEARS after the first click;
//   - success is the contact details themselves arriving, not a label.

const NOT_IT =
  /\b(see (full|less|more)|show (more|less)|don.?t show|navigation|sidebar|notification|settings|account menu|sign (in|out|up)|log (in|out)|share|save|report|copy|back|next|prev|close|cancel|later|not now|top ?up|buy|get more|plans?\b|upgrade|submit|delete|remove|edit|post a)\b/i;
const PRICE = /\d+\s*stars?\b/i;
const CONTACT = /\b(connect|chat|contact|unlock|message|reach|talk|reveal|view client|get in touch)/i;

// How likely a button with this text is the one that unlocks. 0 = never click it.
export function unlockScore(label) {
  const t = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (!t || /^unlocked$/i.test(t)) return 0;
  const score = (PRICE.test(t) ? 3 : 0) + (CONTACT.test(t) ? 2 : 0);
  // A price plus a contact word is certain, whatever the client's name happens to contain.
  return score === 5 || !NOT_IT.test(t) ? score : 0;
}

// Index of the best button, or -1.
export function pickUnlock(labels) {
  let best = -1;
  let top = 0;
  labels.forEach((l, i) => { const s = unlockScore(l); if (s > top) { top = s; best = i; } });
  return best;
}

// Visible, enabled buttons; `onlyNew` skips the ones that were there before the first click.
async function buttons(page, onlyNew) {
  return page.evaluate((onlyNew) => {
    const out = [];
    document.querySelectorAll('button, [role=button]').forEach((b) => {
      const r = b.getBoundingClientRect();
      if (b.disabled || !r.width || !r.height || getComputedStyle(b).visibility === 'hidden') return;
      if (onlyNew && b.dataset.mtOld) return;
      b.dataset.mtId = String(out.length) + (onlyNew ? 'n' : 'a');
      out.push({ id: b.dataset.mtId, label: (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim() });
    });
    return out;
  }, onlyNew);
}

const contactsShown = async (page) =>
  (await page.getByRole('button', { name: /^\s*Unlocked\s*$/i }).count()) > 0 ||
  (await page.getByRole('heading', { name: /contact details/i }).count()) > 0;

// `hasContacts()` says whether the contact data has arrived from the site's server.
// Returns { unlocked, result, seen } — `seen` lists button texts when something was not found.
export async function unlockClient(page, hasContacts) {
  const done = async () => hasContacts() || (await contactsShown(page));
  const waitFor = async (ms, fn) => {
    for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(300)) {
      const v = await fn();
      if (v) return v;
    }
    return null;
  };

  // Give the page a moment: the button can render after the title.
  let seen = [];
  const opener = await waitFor(12_000, async () => {
    if (await done()) return 'done';
    const list = await buttons(page, false);
    seen = list.map((b) => b.label).filter(Boolean);
    const i = pickUnlock(list.map((b) => b.label));
    return i >= 0 ? list[i] : null;
  });
  if (opener === 'done') return { unlocked: true, result: 'already' };
  if (!opener) return { unlocked: false, result: 'no-unlock-button', seen };

  await page.evaluate(() => document.querySelectorAll('button, [role=button]').forEach((b) => { b.dataset.mtOld = '1'; }));
  await page.locator(`[data-mt-id="${opener.id}"]`).first().click();

  const next = await waitFor(15_000, async () => {
    if (await done()) return 'done';
    const list = await buttons(page, true);
    if (list.length) seen = list.map((b) => b.label).filter(Boolean);
    const i = pickUnlock(list.map((b) => b.label));
    return i >= 0 ? list[i] : null;
  });
  if (!next) {
    const poor = seen.some((l) => /top ?up|buy|get more|plans?\b|upgrade/i.test(l));
    await page.keyboard.press('Escape').catch(() => {});
    return { unlocked: false, result: poor ? 'not-enough-stars' : 'no-confirm-button', seen };
  }
  if (next !== 'done') await page.locator(`[data-mt-id="${next.id}"]`).first().click();

  if (await waitFor(20_000, done)) return { unlocked: true, result: 'unlocked' };
  const toast = (await page.locator('[data-sonner-toast]').allInnerTexts().catch(() => [])).join(' | ');
  if (/not enough|insufficient/i.test(toast)) return { unlocked: false, result: 'not-enough-stars' };
  return { unlocked: false, result: `failed: ${toast.slice(0, 120) || 'contact details never appeared'}`, seen };
}
