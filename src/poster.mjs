// Posts scraped jobs to the job board through its admin "Add job" form (there is no API),
// then sets each job's "Publish date & time (IST)" to the source site's posting time.
import { CFG, log, signIn } from './common.mjs';
import { buildJob, extractEmails } from './job-map.mjs';

const boardUrl = () => CFG.targetUrl;

// Permanent record of everything posted to job board, by source ID and by content
// fingerprint, kept 30 days. It lives outside store.items, so it survives the 24-hour cleanup.
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const fp = (row) => `${norm(row.title)}|${norm(row.description).slice(0, 400)}`;

function ledger(store) {
  store.postLedger ??= {};
  for (const it of Object.values(store.items)) {
    if (it.post?.postedAt) store.postLedger[it.id] ??= { title: it.post.title, fp: fp(it.row), postedAt: it.post.postedAt };
  }
  for (const [id, v] of Object.entries(store.postLedger)) {
    if (Date.now() - new Date(v.postedAt) > 30 * 864e5) delete store.postLedger[id];
  }
  return store.postLedger;
}

export function alreadyPosted(store, it) {
  const posted = ledger(store);
  if (it.post?.postedAt || posted[it.id]) return true;
  const f = fp(it.row);
  return Object.values(posted).some((v) => v.fp === f);
}

function markPosted(store, it, rec) {
  it.post = rec;
  ledger(store)[it.id] = { title: rec.title, fp: fp(it.row), postedAt: rec.postedAt };
}

// Ready to post: open, scraped, AI done in the current format (when Groq is on), never posted before.
export function postable(store, { needAi = true } = {}) {
  return Object.values(store.items)
    .filter((it) => (it.row.status === 'open' || it.retry) && it.detail && !alreadyPosted(store, it))
    .filter((it) => !needAi || !CFG.groqKey || it.ai?.format)
    .sort((a, b) => String(b.row.created_at).localeCompare(String(a.row.created_at)));
}

const signedIn = new WeakSet();
async function login(page) {
  if (signedIn.has(page)) return;
  log('Job board: signing in…');
  await signIn(page, {
    url: `${boardUrl()}/auth`, email: CFG.targetEmail, password: CFG.targetPassword, label: 'Job board',
    emailBox: () => page.locator('input[type=email]').first(),
    passwordBox: () => page.locator('input[type=password]').first(),
    // The real submit button: the page also has a "Log in" tab button that only switches tabs.
    // (It has no type attribute, so match by text and take the last one, after the tab button.)
    submit: () => page.locator('button', { hasText: /^\s*(log in|sign in|login)\s*$/i }).last(),
  });
  signedIn.add(page);
}

async function openJobsPage(page) {
  await page.goto(`${boardUrl()}/admin/jobs`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Search jobs').first().waitFor({ timeout: 30_000 });
  await page.waitForLoadState('networkidle').catch(() => {});
}

// Form inputs sit next to their label text; find the first input/textarea/select after it.
function field(scope, label) {
  return scope
    .locator(
      `xpath=.//label[starts-with(normalize-space(.), "${label}")]/following::*[self::input or self::textarea or self::select][1]`,
    )
    .first();
}

async function toasts(page) {
  return (await page.locator('[data-sonner-toast], [role=status], [role=alert]').allInnerTexts().catch(() => []))
    .map((t) => t.trim())
    .filter(Boolean)
    .join(' | ');
}

async function fillForm(page, job) {
  await page.getByRole('button', { name: /add job/i }).first().click();
  const create = page.getByRole('button', { name: /^create job$/i });
  await create.waitFor({ timeout: 15_000 });
  const forms = page.locator('form').filter({ has: create });
  const form = (await forms.count()) ? forms.first() : page;

  await field(form, 'Job title').fill(job.title);
  await field(form, 'Description').fill(job.description);
  await field(form, 'Category').selectOption({ label: job.category });
  await field(form, 'Required skills').fill(job.skills);

  const b = job.budget;
  await field(form, 'Budget type').selectOption(b.type);
  await page.waitForTimeout(400);
  if (b.type === 'hourly' && b.min != null) {
    // Choosing "hourly" swaps the amount box for min + max boxes.
    const minBox = form.locator('xpath=.//label[contains(translate(., "MIN", "min"), "min")]/following::input[1]').first();
    const maxBox = form.locator('xpath=.//label[contains(translate(., "MAX", "max"), "max")]/following::input[1]').first();
    if ((await minBox.count()) && (await maxBox.count())) {
      await minBox.fill(String(b.min));
      await maxBox.fill(String(b.max));
    } else {
      const nums = form.locator('input[type=number]');
      if ((await nums.count()) < 2) throw new Error('Hourly min/max boxes not found');
      await nums.nth(0).fill(String(b.min));
      await nums.nth(1).fill(String(b.max));
    }
  } else if (b.type === 'fixed' && b.amount != null) {
    await field(form, 'Budget amount').fill(String(b.amount));
  }

  if (job.duration) await field(form, 'Estimated duration').selectOption({ label: job.duration });
  await field(form, 'Work location').selectOption({ label: job.workLocation });
  await field(form, 'Experience level').selectOption({ label: job.experience });
  if (job.aboutClient) await field(form, 'About the client').fill(job.aboutClient);
  if (job.clientLocation) await field(form, 'Client location').fill(job.clientLocation);

  // Only emails are filled in the private contact section (one box per email).
  const emailBoxes = form.locator('input[type=email]');
  for (let i = 0; i < job.emails.length; i++) {
    if (i > 0) {
      await form.getByRole('button', { name: /add another email/i }).click();
      await page.waitForTimeout(200);
    }
    await emailBoxes.nth(i).fill(job.emails[i]);
  }

  await create.click();
}

// The admin list is split into pages, so jobs are found with its search box and then handled by job ID.
const titleKey = (t) => String(t).replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60);

// Searches the admin list. Returns [{ jobId, date, time }] for jobs with exactly this title.
async function searchJobs(page, title) {
  await openJobsPage(page);
  // Search with the longest plain piece: commas, brackets and the like can upset the search.
  const piece = title.split(/[^\p{L}\p{N} ]+/u).map((s) => s.trim()).sort((a, b) => b.length - a.length)[0].slice(0, 60);
  await page.locator('xpath=//*[normalize-space(text())="Search jobs"]/following::input[1]').first().fill(piece);
  const key = titleKey(title);
  let rows = [];
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(700);
    rows = await page.evaluate(() => [...document.querySelectorAll('a[href*="/edit-job/"]')].map((a) => {
      let p = a;
      while (p.parentElement && !/job id/i.test(p.innerText)) p = p.parentElement;
      return {
        jobId: a.getAttribute('href').split('/edit-job/')[1].split(/[?#/]/)[0],
        title: p.innerText.trim().split('\n')[0],
        date: p.querySelector('input[type=date]')?.value ?? '',
        time: (p.querySelector('input[type=time]')?.value ?? '').slice(0, 5),
      };
    }));
    // The list has settled once every row matches the search.
    if (i > (rows.length ? 1 : 6) && rows.every((r) => r.title.toLowerCase().includes(piece.toLowerCase()))) break;
  }
  return rows.filter((r) => titleKey(r.title) === key);
}

// One job's controls in the admin list (innermost block with its Edit link and publish inputs).
function jobCard(page, jobId) {
  return page
    .locator('div')
    .filter({ has: page.locator(`a[href*="/edit-job/${jobId}"]`) })
    .filter({ has: page.locator('input[type=time]') })
    .last();
}

// Card fields are a label, an input and a Save button next to it.
const cardInput = (card, label) =>
  card.locator(`xpath=.//*[normalize-space(text())="${label}"]/following::input[1]`).first();

// Sets "Publish date & time (IST)" and "Bid cost" on the job's card, then reloads and reads
// both back to make sure they were saved. The job must be in the list on screen.
async function setCardValues(page, title, jobId, { date, time }, bid) {
  const card = jobCard(page, jobId);
  await card.waitFor({ timeout: 30_000 });
  await card.locator('input[type=date]').first().fill(date);
  await card.locator('input[type=time]').first().fill(time);
  await card.locator('input[type=time]').first().locator('xpath=following::button[1]').click();
  await page.waitForTimeout(1500);

  const bidBox = cardInput(card, 'Bid cost');
  await bidBox.fill(String(bid));
  await bidBox.locator('xpath=following::button[1]').click();
  await page.waitForTimeout(1500);

  await searchJobs(page, title);
  const again = jobCard(page, jobId);
  await again.waitFor({ timeout: 30_000 });
  const got = {
    date: await again.locator('input[type=date]').first().inputValue(),
    time: (await again.locator('input[type=time]').first().inputValue()).slice(0, 5),
    bid: Number(await cardInput(again, 'Bid cost').inputValue()),
  };
  return { publishOk: got.date === date && got.time === time, bidOk: got.bid === bid, got };
}

// Bid cost: random whole number from 2 to 5.
const randomBid = () => 2 + Math.floor(Math.random() * 4);

export async function postJobs(page, store, { limit = Infinity, run, needAi = true }) {
  const queue = postable(store, { needAi }).slice(0, limit);
  if (!queue.length) return log('Job board: nothing new to post.');
  run.posted = 0;
  await login(page);

  for (const it of queue) {
    const job = buildJob(it, CFG);
    log(`Job board → post ${it.id.slice(0, 8)}`);
    try {
      // Safety net against double posting if a previous run crashed before saving its ledger:
      // same title, dated within 2 days of this post. (Older jobs can share a common title.)
      const before = await searchJobs(page, job.title);
      const twin = before.find((r) => Math.abs(new Date(r.date) - new Date(job.publish.date)) <= 2 * 864e5);
      if (twin) {
        markPosted(store, it, { postedAt: new Date().toISOString(), title: job.title, publish: job.publish, jobId: twin.jobId, emails: [], note: 'already on the job board' });
        log('   already on the job board, not posted again');
        if (it.retry) {
          // A retry of a job that is already there: just make sure its publish time and bid are set.
          const bid = randomBid();
          const set = await setCardValues(page, job.title, twin.jobId, job.publish, bid);
          Object.assign(it.post, { publishSet: set.publishOk, bid, bidSet: set.bidOk });
          log(`   card fixed: publish ${set.publishOk ? 'ok' : 'NOT confirmed'}, bid ${set.bidOk ? bid : 'NOT confirmed'}`);
        }
        continue;
      }
      await fillForm(page, job);
      await page.waitForTimeout(2500);
      const said = await toasts(page);
      let made = null;
      for (let i = 0; i < 3 && !made; i++) {
        made = (await searchJobs(page, job.title)).find((r) => !before.some((b) => b.jobId === r.jobId));
      }
      if (!made) throw new Error(`Create job did not show up. ${said}`.trim());
      markPosted(store, it, { postedAt: new Date().toISOString(), title: job.title, publish: job.publish, jobId: made.jobId, emails: job.emails });
      run.posted++;
      log('   created');

      const bid = randomBid();
      const set = await setCardValues(page, job.title, made.jobId, job.publish, bid);
      Object.assign(it.post, { publishSet: set.publishOk, bid, bidSet: set.bidOk });
      log(set.publishOk ? `   publish time set ${job.publish.date} ${job.publish.time} IST` : `   publish time NOT confirmed (page shows ${set.got.date} ${set.got.time})`);
      log(set.bidOk ? `   bid cost set to ${bid}` : `   bid cost NOT confirmed (page shows ${set.got.bid})`);
      if (!set.publishOk) run.notes.push(`Job board publish time not confirmed: ${job.title}`);
      if (!set.bidOk) run.notes.push(`Job board bid cost not confirmed: ${job.title}`);
    } catch (e) {
      run.boardErrors = (run.boardErrors ?? 0) + 1;
      log(`   board error: ${e.message.split('\n')[0]}`);
      run.notes.push(`Job board ${it.id}: ${e.message}`);
      await page.screenshot({ path: 'error-post.png', fullPage: true }).catch(() => {});
    }
    await page.waitForTimeout(1500);
  }
}

// Jobs already on the board whose client email was only found later (unlocking failed or came
// after posting). Emails recorded at posting time are trusted; older records are compared by time.
export function missingEmails(store) {
  return Object.values(store.items)
    .map((it) => ({ it, emails: extractEmails(it) }))
    .filter(({ it, emails }) => it.post?.postedAt && emails.length && (it.post.emails
      ? emails.some((e) => !it.post.emails.includes(e))
      : new Date(it.detail.scrapedAt) > new Date(it.post.postedAt)))
    .sort((a, b) => String(a.it.row.created_at).localeCompare(String(b.it.row.created_at)));
}

// Adds the emails on the job's edit page. Only empty email boxes are touched; an email that is
// already there stays. Nothing is saved unless the page is certainly the right job.
export async function fillMissingEmails(page, store, { limit = Infinity, run }) {
  const queue = missingEmails(store).slice(0, limit);
  if (!queue.length) return;
  log(`Job board: ${queue.length} job(s) need an email added.`);
  run.emailsAdded = 0;
  await login(page);

  for (const { it, emails } of queue) {
    log(`Job board → email for ${it.id.slice(0, 8)}`);
    try {
      const { title, publish } = it.post;
      let { jobId } = it.post;
      if (!jobId) {
        const found = await searchJobs(page, title);
        const exact = found.filter((r) => r.date === publish?.date && r.time === publish?.time);
        const pick = exact.length ? exact : found.filter((r) => r.date === publish?.date);
        if (pick.length !== 1) throw new Error(`found ${found.length} job(s) titled "${title}", ${pick.length} with the right publish time`);
        jobId = pick[0].jobId;
      }

      const open = async () => {
        await page.goto(`${boardUrl()}/edit-job/${jobId}`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: /save changes/i }).waitFor({ timeout: 30_000 });
        for (let i = 0; i < 20 && !(await field(page, 'Job title').inputValue()); i++) await page.waitForTimeout(300);
        const shown = await field(page, 'Job title').inputValue();
        if (titleKey(shown) !== titleKey(title)) throw new Error(`edit page shows a different job ("${shown.slice(0, 60)}")`);
        const vals = await page.locator('input[type=email]').evaluateAll((els) => els.map((e) => e.value.trim().toLowerCase()));
        return vals;
      };

      let have = await open();
      const add = emails.filter((e) => !have.includes(e));
      if (add.length) {
        for (const email of add) {
          let slot = have.indexOf('');
          if (slot < 0) {
            await page.getByRole('button', { name: /add another email/i }).click();
            await page.waitForTimeout(300);
            slot = have.length;
            have.push('');
          }
          await page.locator('input[type=email]').nth(slot).fill(email);
          have[slot] = email;
        }
        await page.getByRole('button', { name: /save changes/i }).click();
        await page.waitForTimeout(2500);
        const said = await toasts(page);
        have = await open(); // read back after a reload
        if (!emails.every((e) => have.includes(e))) throw new Error(`email not saved. ${said}`.trim());
        run.emailsAdded++;
      }
      Object.assign(it.post, { jobId, emails, emailsAddedAt: new Date().toISOString() });
      log(add.length ? '   email saved' : '   email was already there');
    } catch (e) {
      run.boardErrors = (run.boardErrors ?? 0) + 1;
      log('   email step failed');
      run.notes.push(`Email for ${it.id.slice(0, 8)} not added: ${e.message.split('\n')[0]}`);
    }
    await page.waitForTimeout(800);
  }
}
