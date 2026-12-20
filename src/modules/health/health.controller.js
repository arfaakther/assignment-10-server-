import mongoose from "mongoose";

// mongoose readyState: 0=disconnected, 1=connected, 2=connecting, 3=disconnecting
const databaseStates = [
  "disconnected",
  "connected",
  "connecting",
  "disconnecting",
];

export const getHealth = (req, res) => {
  res.status(200).json({
    success: true,
    message: "CropShop API is running",
    timestamp: new Date().toISOString(),
    database: databaseStates[mongoose.connection.readyState] ?? "unknown",
    uptime: Math.round(process.uptime()),
  });
};
