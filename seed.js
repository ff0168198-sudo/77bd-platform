import pg from 'pg';
import bcrypt from 'bcrypt';
import { readFileSync } from 'fs';
import { createClient } from 'redis';

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

console.log('⏳ Running schema...');
const schema = readFileSync('./schema.sql', 'utf8');
await db.query(schema);
console.log('✅ Schema done');

const hash = await bcrypt.hash('Admin@77BD#2026', 12);
await db.query(
  `INSERT INTO admins (username,password_hash,role) VALUES ('superadmin',$1,'superadmin') ON CONFLICT (username) DO NOTHING`,
  [hash]
);
console.log('✅ Superadmin: superadmin / Admin@77BD#2026');

const games = [
  ['spribe_aviator','Aviator','SPRIBE','crash','https://demo.spribe.io/games/aviator',true,1],
  ['jili_superace','Super Ace','JILI','slot','',true,2],
  ['jili_boxing','Boxing King','JILI','slot','',false,3],
  ['jili_fortune','Fortune Gems','JILI','slot','',false,4],
  ['pp_gates','Gates of Olympus','PP','slot','',false,5],
  ['pp_sweet','Sweet Bonanza','PP','slot','',false,6],
  ['evo_crazytime','Crazy Time','Evolution','live','',true,7],
  ['evo_baccarat','Speed Baccarat','Evolution','live','',false,8],
  ['evo_roulette','Lightning Roulette','Evolution','live','',false,9],
  ['jili_fish','Fish World','JILI','fishing','',false,10],
  ['ka_ocean','Ocean King','KA Gaming','fishing','',false,11],
  ['jili_mega','Mega Fishing','JILI','fishing','',false,12],
];

for (const [id,name,provider,category,iframe_url,is_featured,sort_order] of games) {
  await db.query(
    `INSERT INTO games (id,name,provider,category,iframe_url,is_featured,sort_order,is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) ON CONFLICT (id) DO NOTHING`,
    [id,name,provider,category,iframe_url,is_featured,sort_order]
  );
}
console.log('✅ 12 games seeded');

await redis.disconnect();
await db.end();
console.log('\n🚀 Done! Platform ready.');
