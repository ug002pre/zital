// database.js — Simple JSON file-based database
// You can later swap this for MongoDB or Firebase

const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, 'users.json');

// Initialize DB file if it doesn't exist
if (!fs.existsSync(DB_FILE)) {
  fs.writeFileSync(DB_FILE, JSON.stringify({}), 'utf-8');
}

function readDB() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

// ========== DATABASE METHODS ==========

async function getUser(userId) {
  const db = readDB();
  return db[String(userId)] || null;
}

async function createUser(userData) {
  const db = readDB();
  db[String(userData.userId)] = userData;
  writeDB(db);
  return userData;
}

async function updateUser(userId, updates) {
  const db = readDB();
  const existing = db[String(userId)] || {};
  db[String(userId)] = { ...existing, ...updates };
  writeDB(db);
  return db[String(userId)];
}

async function getAllUsers() {
  const db = readDB();
  return Object.values(db);
}

async function getUsersByPlan(plan) {
  const all = await getAllUsers();
  return all.filter(u => u.plan === plan);
}

async function getStats() {
  const all = await getAllUsers();
  return {
    total: all.length,
    free: all.filter(u => u.plan === 'free').length,
    pro: all.filter(u => u.plan === 'pro').length,
    elite: all.filter(u => u.plan === 'elite').length,
  };
}

module.exports = {
  getUser,
  createUser,
  updateUser,
  getAllUsers,
  getUsersByPlan,
  getStats,
};
