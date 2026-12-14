/**
 * 모바일 청첩장 방명록 서버 (Google Apps Script)
 * - 방명록: 구글 드라이브의 JSON 파일 하나(wedding-guestbook.json)에 저장. DB 없음
 * 설치 방법은 같은 폴더의 README.md 참고
 */
const GB_FILE_NAME = 'wedding-guestbook.json';
const props = PropertiesService.getScriptProperties();

// 보안 설정
const MIN_FILL_MS = 3000;       // 작성 창을 연 뒤 이보다 빨리 보내면 봇으로 봄
const MAX_POSTS_PER_MIN = 10;   // 전체 기준 1분에 저장할 수 있는 글 수 (도배 방지)
const MAX_ENTRIES = 2000;       // 방명록 최대 글 수
const MAX_DELETE_FAILS = 5;     // 삭제 비밀번호를 이만큼 틀리면
const LOCK_SECONDS = 15 * 60;   // 이 시간 동안 그 글 삭제를 잠금
const HASH_ROUNDS = 300;        // 비밀번호 해시 반복 횟수
// 관리자 비밀번호: 스크립트 속성 ADMIN_PW 에 넣으면 그 비밀번호로 어떤 글이든 지울 수 있음 (README 참고)

// 최초 1회 실행: 권한 승인 + 파일 생성. 실행 로그에 파일 주소가 찍힘
function setup() {
  Logger.log('방명록 JSON: ' + gbFile().getUrl());
}

function doGet(e) {
  if ((e.parameter.type || 'guestbook') === 'guestbook') return out({ ok: true, entries: publicList(readGb()) });
  return out({ ok: false, error: 'unknown type' });
}

function doPost(e) {
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'bad request' }); }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000); // 동시에 여러 명이 써도 파일이 꼬이지 않게
  try {
    if (d.type === 'guestbook') {
      const name = clean(d.name, 20), msg = clean(d.msg, 300), pw = String(d.pw || '').slice(0, 64);
      if (!name || !msg || pw.length < 4) return out({ ok: false, error: 'invalid' });
      const list = readGb();
      // 스팸 막기: 숨김 칸을 채웠거나 너무 빨리 제출하면 봇으로 보고 저장하지 않음 (봇이 눈치채지 못하게 성공처럼 응답)
      if (d.website || Number(d.t) < MIN_FILL_MS) return out({ ok: true, entries: publicList(list) });
      if (!rateOk()) return out({ ok: false, error: 'busy' });
      if (list.length >= MAX_ENTRIES) return out({ ok: false, error: 'full' });
      if (list.some(function (x) { return x.name === name && x.msg === msg; })) return out({ ok: false, error: 'duplicate' });
      const salt = Utilities.getUuid();
      list.push({ id: Utilities.getUuid(), name: name, msg: msg, at: new Date().toISOString(), s: salt, pw: hash(pw, salt) });
      writeGb(list);
      return out({ ok: true, entries: publicList(list) });
    }

    if (d.type === 'guestbook-delete') {
      const id = String(d.id || ''), pw = String(d.pw || '').slice(0, 64);
      const list = readGb();
      const i = list.findIndex(function (x) { return x.id === id; });
      if (i < 0) return out({ ok: false, error: 'not found' });
      // 비밀번호 맞히기 공격 막기: 한 글에 5번 틀리면 15분 잠금
      const cache = CacheService.getScriptCache(), failKey = 'fail_' + id;
      const fails = Number(cache.get(failKey) || 0);
      if (fails >= MAX_DELETE_FAILS) return out({ ok: false, error: 'locked' });
      if (!checkPw(list[i], pw) && !isAdmin(pw)) {
        cache.put(failKey, String(fails + 1), LOCK_SECONDS);
        return out({ ok: false, error: 'password' });
      }
      cache.remove(failKey);
      list.splice(i, 1);
      writeGb(list);
      return out({ ok: true, entries: publicList(list) });
    }


    return out({ ok: false, error: 'unknown type' });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 방명록 JSON 파일 ---------- */
function gbFile() {
  const id = props.getProperty('GB_FILE_ID');
  if (id) return DriveApp.getFileById(id);
  const f = DriveApp.createFile(GB_FILE_NAME, '[]', 'application/json');
  props.setProperty('GB_FILE_ID', f.getId());
  return f;
}
function readGb() {
  try { return JSON.parse(gbFile().getBlob().getDataAsString('utf-8')) || []; } catch (e) { return []; }
}
function writeGb(list) { gbFile().setContent(JSON.stringify(list, null, 1)); }
// 비밀번호 해시는 밖으로 내보내지 않음
function publicList(list) {
  return list.map(function (x) { return { id: x.id, name: x.name, msg: x.msg, at: x.at }; })
             .sort(function (a, b) { return a.at < b.at ? 1 : -1; });
}


/* ---------- 공통 ---------- */
// 글마다 다른 salt + 여러 번 반복한 SHA-256
function hash(pw, salt) {
  let h = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + pw, Utilities.Charset.UTF_8);
  for (let i = 1; i < HASH_ROUNDS; i++) {
    h = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h.concat(Utilities.newBlob(salt).getBytes()));
  }
  return Utilities.base64Encode(h);
}
// 예전 방식(전체 공용 salt, 1회 해시)으로 저장된 글도 지울 수 있게 함
function legacyHash(pw) {
  const salt = props.getProperty('SALT') || '';
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + pw, Utilities.Charset.UTF_8));
}
function checkPw(entry, pw) {
  if (!pw) return false;
  return safeEqual(entry.pw, entry.s ? hash(pw, entry.s) : legacyHash(pw));
}
function isAdmin(pw) {
  const admin = props.getProperty('ADMIN_PW');
  return !!admin && admin.length >= 8 && safeEqual(admin, pw);
}
// 비교 시간으로 비밀번호를 추측하지 못하게 끝까지 비교
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
// 1분 단위로 저장 횟수를 셈
function rateOk() {
  const cache = CacheService.getScriptCache();
  const key = 'rate_' + Math.floor(Date.now() / 60000);
  const n = Number(cache.get(key) || 0);
  if (n >= MAX_POSTS_PER_MIN) return false;
  cache.put(key, String(n + 1), 120);
  return true;
}
// 제어 문자, 글자 방향을 뒤집는 문자, 보이지 않는 문자를 지움
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/g, '').trim().slice(0, max);
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
