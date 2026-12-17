# ระบบจัดการอุปกรณ์และงานโรงแรม

English: Thai-language hotel room, equipment, and work-order app. One static `index.html` talks to Supabase (Auth, Postgres, Storage) and is published by GitHub Pages from the repository root.

พนักงานเข้าสู่ระบบด้วยบัญชี Supabase แล้วดูห้อง/อุปกรณ์ แจ้งงาน เลื่อนสถานะใบงาน แนบรูป และส่งออกรายงาน บัญชีที่มีบทบาท `ผู้จัดการ` เพิ่มห้อง เปลี่ยนสถานะห้อง และลบรูปได้

## สิ่งที่มีในรีโป

| ไฟล์ | หน้าที่ |
| --- | --- |
| `index.html` | ทั้งแอป (หน้าเข้าสู่ระบบ รีเซ็ตรหัส รายการห้อง ปฏิทิน รายงาน) |
| `.github/workflows/static.yml` | ตรวจเอาต์คอมมิตแล้วอัปโหลดรากรีโปขึ้น GitHub Pages |
| `supabase/migrations/20261214213337_new-migration.sql` | สคีมา ตาราง RLS และถังรูป `job-photos` สำหรับสร้างฐานข้อมูลใหม่ |

คีย์ที่อยู่ใน `index.html` เป็น publishable/anon key ซึ่งออกแบบมาให้เปิดเผยในเบราว์เซอร์ได้ ไม่มี service-role key ในรีโป

## รันบนเครื่อง

ต้องเปิดผ่านเว็บเซิร์ฟเวอร์ ไม่ใช่การดับเบิลคลิกไฟล์ (`file://` ทำให้ Supabase และ `crypto.randomUUID` ใช้ไม่ได้)

```bash
python3 -m http.server 4173
```

แล้วเปิด `http://127.0.0.1:4173/`

ใน Supabase → Authentication → URL Configuration ให้ใส่ redirect URL นี้ด้วย ถ้าจะทดสอบลืมรหัสผ่าน:

- `http://127.0.0.1:4173/`
- `http://localhost:4173/`

## ตั้งค่า Supabase

1. สร้างโปรเจกต์ แล้วรันไฟล์ migration (SQL Editor หรือ `supabase db push`) ไฟล์นี้สร้างตาราง `users`, `rooms`, `jobs`, `job_photos` นโยบาย RLS และถังเก็บรูปส่วนตัวชื่อ `job-photos` (ขนาดไม่เกิน 10 MB)
2. ปิดการสมัครสมาชิกสาธารณะ (Authentication → Sign In / Providers → Disable signup) แอปไม่มีหน้าสมัคร และคนที่สมัครเองจะได้แถวใน `users` โดยอัตโนมัติ
3. สร้างผู้ใช้ใน Authentication แล้วใส่ชื่อใน User Metadata เป็น `full_name` ถ้าต้องการ ทริกเกอร์จะสร้างแถว `public.users` ให้บทบาทเริ่มต้นเป็น `พนักงาน`
4. ตั้งผู้จัดการคนแรก (แทนที่ UUID ด้วย id จาก Authentication):

```sql
update public.users
set role = 'ผู้จัดการ'
where id = '<auth-user-uuid>';
```

5. คัดลอก Project URL กับ publishable key ไปที่ค่า `SUPABASE_URL` และ `SUPABASE_PUBLISHABLE_KEY` ใน `index.html` ถ้าไม่ใช้โปรเจกต์เดิม
6. ใส่ URL ของเว็บในรายการ Redirect URLs เช่น `https://poprak.github.io/Prom-hotel-zaza/`

โปรเจกต์ที่ใช้อยู่ตอนนี้มีตารางครบแล้ว แต่การเรียกดูถัง `job-photos` ด้วย anon key ได้ `Bucket not found` ถ้าอัปโหลดรูปแล้วขึ้นว่าไม่พบที่เก็บรูป ให้สร้างถังชื่อ `job-photos` แบบ private จำกัด 10 MB (ชนิดไฟล์ jpeg, png, webp, heic, heif) และเปิด policy ให้พนักงานที่ `is_active` อ่าน/อัปโหลด ส่วนผู้จัดการลบได้ ตามไฟล์ migration

## เผยแพร่ (GitHub Pages)

เวิร์กโฟลว์รันเมื่อมีการ push ขึ้น `main` หรือกดรันเองในแท็บ Actions

1. Settings → Pages → Build and deployment → Source เป็น **GitHub Actions**
2. เวิร์กโฟลว์ดึงคอมมิตที่ทริกเกอร์ด้วย `git init --object-format=sha256` แล้วอัปโหลดรากรีโป (`path: '.'`) รีโปนี้เก็บอ็อบเจกต์แบบ SHA-256 จึงใช้ `actions/checkout` ไม่ได้ และไม่มีโฟลเดอร์ `source`
3. ขั้นตอน build กับ deploy แยก job เพื่อให้ขั้นตอน deploy เห็น artifact ชื่อ `github-pages`

หลังสำเร็จ เว็บอยู่ที่ URL ใน environment `github-pages` โดยทั่วไปคือ `https://<user>.github.io/<repo>/`

## การใช้งานสั้น ๆ

- พนักงานแจ้งงาน เปลี่ยนสถานะใบงาน และแนบรูปได้
- ผู้จัดการเพิ่ม/แก้ไข/ลบห้อง เปลี่ยนชื่ออาคาร เปลี่ยนสถานะห้อง และลบหรือแทนที่รูปได้ การลบห้องที่มีงานค้างต้องพิมพ์เลขห้องยืนยัน เพราะงาน รูป และประวัติของห้องนั้นถูกลบไปด้วย
- ชื่ออาคารห้ามเป็น `ทั้งหมด` เพราะคำนี้ใช้เป็นค่า "ทุกอาคาร" ในตัวกรอง
- รายงานเลือกแถวแล้วดาวน์โหลดเป็น `.xlsx` ได้ (ต้องมีอินเทอร์เน็ตตอนโหลดไลบรารี SheetJS)

## หมายเหตุ

ไฟล์ `index new1.1.html` ถูกลบเพราะเนื้อหาตรงกับ `index.html` ทุกไบต์ ชื่อมีช่องว่าง และถ้าปล่อยไว้ GitHub Pages จะเสิร์ฟสำเนาที่สองที่ URL คนละอัน
