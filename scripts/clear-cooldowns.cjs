const fs = require("fs");
const path = require("path");
const filePath = path.join(__dirname, "..", "pool-memory.json");

console.log("🔄 Clearing all cooldowns from pool-memory.json...\n");

const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
let poolCooldownCount = 0;
let tokenCooldownCount = 0;

for (const [key, pool] of Object.entries(data)) {
  let cleared = false;
  
  // Clear pool cooldown
  if (pool.cooldown_until) {
    delete pool.cooldown_until;
    delete pool.cooldown_reason;
    poolCooldownCount++;
    cleared = true;
  }
  
  // Clear token cooldown
  if (pool.base_mint_cooldown_until) {
    delete pool.base_mint_cooldown_until;
    delete pool.base_mint_cooldown_reason;
    tokenCooldownCount++;
    cleared = true;
  }
  
  if (cleared) {
    console.log(`✅ Cleared: ${pool.name || key}`);
  }
}

fs.writeFileSync(filePath, JSON.stringify(data, null, 2));

console.log("\n📊 Summary:");
console.log(`   Pool cooldowns cleared: ${poolCooldownCount}`);
console.log(`   Token cooldowns cleared: ${tokenCooldownCount}`);
console.log(`   Total cleared: ${poolCooldownCount + tokenCooldownCount}`);
console.log("\n✅ Done! All cooldowns have been reset.");
