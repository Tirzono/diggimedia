// What a brief holds, shared by the form handler and the admin pages.

export const FIELDS = {
  name: { label: 'Name', max: 120, required: true },
  business: { label: 'Business', max: 160, required: true },
  email: { label: 'Email', max: 200, required: true },
  phone: { label: 'Phone', max: 40 },
  about: { label: 'What the business does', max: 4000, required: true, block: true },
  content: { label: 'What should be on the website', max: 6000, required: true, block: true },
  size: { label: 'Size', max: 40 },
  style: { label: 'Look and feel', max: 3000, block: true },
  links: { label: 'Links', max: 3000, block: true },
  domain: { label: 'Has a domain name', max: 40 },
};

// Where a brief is in the process, as the admin page moves it along.
export const STATUSES = ['new', 'working', 'concept sent', 'won', 'lost', 'spam'];

// The table is made on first use, so a new database needs no migration step.
let ready = false;
export async function ensureSchema(db) {
  if (ready) return;
  await db.exec(
    'CREATE TABLE IF NOT EXISTS briefs (' +
      'id TEXT PRIMARY KEY, created_at TEXT NOT NULL, host TEXT, ip_hash TEXT, bytes INTEGER NOT NULL DEFAULT 0, ' +
      "status TEXT NOT NULL DEFAULT 'new', notes TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '[]', " +
      Object.keys(FIELDS).map((key) => `${key} TEXT`).join(', ') +
      ')',
  );
  await db.exec('CREATE INDEX IF NOT EXISTS briefs_created_at ON briefs (created_at)');
  ready = true;
}
