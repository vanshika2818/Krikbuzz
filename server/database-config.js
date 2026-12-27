import 'dotenv/config';

export const databaseSchema = (() => {
  try { return new URL(process.env.DATABASE_URL).searchParams.get('schema') || 'public'; }
  catch { return 'public'; }
})();
