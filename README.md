# 77BD Gaming Platform

## ⚡ 10 মিনিটে Deploy করো

### Step 1 — Supabase (Database)
1. https://supabase.com → GitHub দিয়ে Sign up
2. New Project → নাম: `77bd` → Region: Singapore → Create
3. Settings → Database → URI copy করো
4. SQL Editor → schema.sql এর সব content paste → RUN

### Step 2 — Upstash (Redis)
1. https://upstash.com → GitHub দিয়ে Sign up
2. Create Database → নাম: `77bd` → Region: ap-southeast-1
3. Redis URL copy করো (rediss://...)

### Step 3 — GitHub (Code Upload)
1. https://github.com → New Repository → নাম: `77bd-api` → Public → Create
2. তোমার PC তে এই folder open করো
3. এই commands run করো:
```
git init
git add .
git commit -m "first commit"
git branch -M main
git remote add origin https://github.com/তোমার-username/77bd-api.git
git push -u origin main
```

### Step 4 — Railway (Backend API)
1. https://railway.app → GitHub দিয়ে Sign up
2. New Project → Deploy from GitHub repo → 77bd-api select
3. Variables tab এ এগুলো add করো:

```
DATABASE_URL = (Supabase থেকে)
REDIS_URL = (Upstash থেকে)
JWT_SECRET = kj3h4g5j6k7l8m9n0p1q2r3s4t5u6v7w8x9y0z1a2b3c4d5e6f7g8h9i0j
JWT_REFRESH = z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3h2g1f0e9d8c7b6a5z4y3x2w1v
ADMIN_JWT_SECRET = admin77bdSecretKey2026ChangeMeNow
PORT = 3001
NODE_ENV = production
FRONTEND_URL = https://77bd-game.vercel.app
BASE_URL = (Railway deploy হওয়ার পর তোমার URL)
```

4. Deploy হলে Settings → Domain → URL copy করো
5. আবার Variables এ গিয়ে BASE_URL তে সেই URL বসাও
6. Deploy tab → Run Command: `node seed.js` → একবার run করো

### Step 5 — Vercel (Frontend)
1. https://vercel.com → GitHub দিয়ে Sign up
2. New Project → 77bd-api repo import
3. Root Directory: `./` (same repo)
4. Framework: Other
5. Deploy
6. তোমার Vercel URL copy করো (77bd-game.vercel.app)
7. Railway Variables এ FRONTEND_URL আপডেট করো

### Step 6 — API URL বসাও
index.html আর admin.html এ `YOUR_RAILWAY_URL` এর জায়গায়
তোমার actual Railway URL বসাও

---

## Login Info (প্রথমবার)
- Admin URL: https://তোমার-vercel-url/admin
- Username: superadmin
- Password: Admin@77BD#2026
- **প্রথম login এর পরই password পরিবর্তন করো**

---

## File Structure
```
77bd/
├── server.js          # Main API server
├── routes/
│   └── admin.js       # Admin API routes
├── schema.sql         # Database structure
├── seed.js            # First-time DB setup
├── index.html         # Player frontend
├── admin.html         # Admin dashboard
├── package.json       # Dependencies
├── railway.json       # Railway config
├── vercel.json        # Vercel config
├── .env.example       # Environment variables template
└── .gitignore
```

---

## Troubleshooting
- **Railway deploy fail** → Logs tab দেখো, DATABASE_URL ঠিক আছে কিনা চেক করো
- **Login কাজ করছে না** → seed.js রান হয়েছে কিনা চেক করো
- **CORS error** → Railway Variables এ FRONTEND_URL সঠিক দাও
- **Redis error** → Upstash URL rediss:// দিয়ে শুরু হচ্ছে কিনা দেখো
