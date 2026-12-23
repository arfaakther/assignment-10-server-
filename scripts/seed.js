import mongoose from "mongoose";
import connectDB from "../src/config/database.js";
import { env } from "../src/config/env.js";
import Crop from "../src/modules/crops/crop.model.js";
import Batch from "../src/modules/batches/batch.model.js";

/**
 * Idempotent seed data for KrishiHaat (safe to run any number of times).
 *
 * Root cause fixed here: Crop.name has a UNIQUE index (`name_1`), so a
 * naive `Crop.create(...)` / insertMany seed throws E11000 duplicate-key
 * on every re-run (and on the very first run if any crop already exists).
 * This script therefore UPSERTS crops by name ($setOnInsert), which can
 * never duplicate-key and never overwrites existing documents.
 *
 * Batch seeding is equally guarded: each demo batch is looked up by its
 * fixed title first and only created when missing, so re-runs create
 * nothing. Batches belong to EXISTING verified operators and use
 * EXISTING crops (snapshots copied like the real create flow).
 *
 * This script deliberately does NOT create users, orders, or payments:
 * paid orders must come from the real SSLCommerz flow, never fabricated.
 * It only fills gaps for the assignment's data minimums:
 *   - at least 8 active crops
 *   - at least 2 verified operators (reported, never created here)
 *   - a mix of open / sold-out / dispatched / delivered / cancelled batches
 *
 * Run:  npm run seed        (from the backend folder, with .env present)
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// Canonical crop catalog (name is the unique key). Existing documents
// are left untouched on re-runs; only missing crops are inserted.
const CROPS = [
  { name: "Himsagar Mango", category: "Fruit", image: "https://images.unsplash.com/photo-1553279768-865429fa0078", season: "May - July", description: "Sweet Himsagar mangoes from Rajshahi orchards." },
  { name: "Langra Mango", category: "Fruit", image: "https://images.unsplash.com/photo-1553279768-865429fa0078", season: "June - July", description: "Fibrous, aromatic Langra mangoes." },
  { name: "Amrapali Mango", category: "Fruit", image: "https://images.unsplash.com/photo-1553279768-865429fa0078", season: "June - July", description: "Small, intensely sweet Amrapali mangoes." },
  { name: "Kathal (Jackfruit)", category: "Fruit", image: "https://images.unsplash.com/photo-1604495772376-9657f0035eb5", season: "May - July", description: "Sweet ripe jackfruit, picked to order." },
  { name: "Pineapple", category: "Fruit", image: "https://images.unsplash.com/photo-1550258987-190a2d41a8ba", season: "May - August", description: "Sun-ripened pineapples from Sylhet gardens." },
  { name: "Thai Guava", category: "Fruit", image: "https://images.unsplash.com/photo-1536511132770-e5058c7e8c46", season: "July - September", description: "Crisp Thai guavas with a mild sweetness." },
  { name: "BRRI Dhan 28", category: "Rice & Grain", image: "https://images.unsplash.com/photo-1586201375761-83865001e31c", season: "March - May", description: "Fine BRRI Dhan 28 paddy rice, milled fresh." },
  { name: "Miniket Rice", category: "Rice & Grain", image: "https://images.unsplash.com/photo-1586201375761-83865001e31c", season: "November - December", description: "Aromatic Miniket rice for everyday meals." },
  { name: "Golden Maize", category: "Rice & Grain", image: "https://images.unsplash.com/photo-1551754655-cd27e38d2076", season: "March - June", description: "Golden maize cobs and kernels." },
  { name: "Cabbage", category: "Vegetable", image: "https://images.unsplash.com/photo-1594282486552-05b4d80fbb9f", season: "November - February", description: "Firm winter cabbages." },
  { name: "Eggplant (Brinjal)", category: "Vegetable", image: "https://images.unsplash.com/photo-1659261200847-9c5f3a3a1f5e", season: "Year-round", description: "Glossy brinjals for everyday curries." },
  { name: "Pumpkin", category: "Vegetable", image: "https://images.unsplash.com/photo-1570586437263-ab629fccc818", season: "Year-round", description: "Sweet pumpkins, great roasted or curried." },
  { name: "Tomato", category: "Vegetable", image: "https://images.unsplash.com/photo-1546094096-0df4bcaaa337", season: "November - March", description: "Vine-ripened tomatoes." },
];

// Demo batches that fill the assignment's status mix. `daysFromNow`
// positions the harvest date relative to when the script runs.
const SEED_BATCHES = [
  {
    title: "Seed - Sold Out Himsagar Mango (Rajshahi)",
    cropName: "Himsagar Mango",
    status: "open",
    totalKg: 250,
    availableKg: 0, // sold out: open for display, nothing left to order
    pricePerKg: 120,
    minOrderKg: 5,
    deliveryCharge: 60,
    district: "Rajshahi",
    daysFromNow: 21,
  },
  {
    title: "Seed - Dispatched Miniket Rice (Dhaka)",
    cropName: "Miniket Rice",
    status: "dispatched",
    totalKg: 400,
    availableKg: 400,
    pricePerKg: 65,
    minOrderKg: 10,
    deliveryCharge: 50,
    district: "Dhaka",
    daysFromNow: -3,
  },
  {
    title: "Seed - Delivered BRRI Dhan 28 (Rangpur)",
    cropName: "BRRI Dhan 28",
    status: "delivered",
    totalKg: 500,
    availableKg: 500,
    pricePerKg: 58,
    minOrderKg: 10,
    deliveryCharge: 40,
    district: "Rangpur",
    daysFromNow: -10,
  },
  {
    title: "Seed - Cancelled Golden Maize (Khulna)",
    cropName: "Golden Maize",
    status: "cancelled",
    totalKg: 300,
    availableKg: 300,
    pricePerKg: 32,
    minOrderKg: 10,
    deliveryCharge: 30,
    district: "Khulna",
    daysFromNow: -5,
  },
];

async function seedCrops() {
  let created = 0;
  let existing = 0;
  for (const crop of CROPS) {
    // Upsert by the unique name — the duplicate-key-safe pattern.
    const result = await Crop.updateOne(
      { name: crop.name },
      { $setOnInsert: { ...crop, isActive: true } },
      { upsert: true }
    );
    if (result.upsertedCount > 0) created += 1;
    else existing += 1;
  }
  console.log(`Crops: ${created} created, ${existing} already existed (upsert by unique name).`);
}

async function seedBatches() {
  const users = mongoose.connection.db.collection("user");
  const operators = await users
    .find({ role: "operator", isVerified: true })
    .sort({ createdAt: 1 })
    .limit(4)
    .toArray();

  console.log(`Verified operators in DB: ${operators.length} (assignment minimum: 2)`);
  if (operators.length === 0) {
    console.log("No verified operator found — skipping batch seeding. Verify an operator via the admin dashboard, then re-run.");
    return;
  }

  let created = 0;
  let existing = 0;
  for (let i = 0; i < SEED_BATCHES.length; i++) {
    const seed = SEED_BATCHES[i];
    const already = await Batch.findOne({ title: seed.title }).lean();
    if (already) {
      existing += 1;
      continue;
    }

    const crop = await Crop.findOne({ name: seed.cropName }).lean();
    if (!crop) {
      console.log(`Skipping "${seed.title}": crop "${seed.cropName}" not found.`);
      continue;
    }
    const operator = operators[i % operators.length];

    await Batch.create({
      cropId: crop._id,
      cropName: crop.name,
      category: crop.category,
      title: seed.title,
      description: `Seed demo batch (${seed.status}) for the KrishiHaat assignment data mix. Created by scripts/seed.js — safe to re-run.`,
      image: crop.image,
      district: seed.district,
      harvestDate: new Date(Date.now() + seed.daysFromNow * DAY_MS),
      totalKg: seed.totalKg,
      availableKg: seed.availableKg,
      reservedKg: 0,
      pricePerKg: seed.pricePerKg,
      minOrderKg: seed.minOrderKg,
      deliveryCharge: seed.deliveryCharge,
      status: seed.status,
      operatorId: operator._id,
      operatorName: operator.name,
      operatorEmail: operator.email,
      farmName: operator.farmName ?? "",
    });
    created += 1;
  }
  console.log(`Seed batches: ${created} created, ${existing} already existed (looked up by fixed title).`);
}

async function reportCounts() {
  const db = mongoose.connection.db;
  const cropsTotal = await Crop.countDocuments({});
  const cropsActive = await Crop.countDocuments({ isActive: true });
  const verifiedOps = await db
    .collection("user")
    .countDocuments({ role: "operator", isVerified: true });
  const byStatus = await Batch.aggregate([
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]).exec();
  const soldOutOpen = await Batch.countDocuments({ status: "open", availableKg: 0 });
  const paidOrders = await db.collection("orders").countDocuments({ paymentStatus: "paid" });

  console.log("--- Final counts ---");
  console.log(`Crops: ${cropsActive} active / ${cropsTotal} total (minimum 8 active)`);
  console.log(`Verified operators: ${verifiedOps} (minimum 2)`);
  console.log(
    `Batches by status: ${byStatus.map((row) => `${row._id}=${row.n}`).join(", ")}` +
      ` | open-but-sold-out=${soldOutOpen}`
  );
  console.log(`Paid orders (unchanged by this script): ${paidOrders}`);
}

async function main() {
  await connectDB(env.MONGODB_URI);
  await seedCrops();
  await seedBatches();
  await reportCounts();
  await mongoose.disconnect();
  console.log("Seed complete.");
}

main().catch(async (error) => {
  console.error("Seed failed:", error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
