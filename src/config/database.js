import mongoose from "mongoose";

// Connect to MongoDB. Called once from server.js — do not call it elsewhere.
const connectDB = async (uri) => {
  if (!uri) {
    console.warn(
      "MONGODB_URI is not set. Skipping MongoDB connection. " +
        "Add your connection string to .env when you are ready to use the database."
    );
    return null;
  }

  try {
    const connection = await mongoose.connect(uri);
    console.log(
      `MongoDB connected: ${connection.connection.host}/${connection.connection.name}`
    );
    return connection;
  } catch (error) {
    console.error(`MongoDB connection failed: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
