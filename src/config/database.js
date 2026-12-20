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
    // Which database? The name in the URI path wins
    // (e.g. "...mongodb.net/krishihaat?..." -> "krishihaat").
    // If the URI has NO database name, the MongoDB driver silently
    // defaults to a database called "test" — so fall back explicitly
    // to this project's database and warn, instead of landing on "test".
    // (Parse manually: `new URL()` rejects multi-host mongodb:// URIs,
    // because the comma-separated host list is not a valid web URL host.)
    const getDbNameFromUri = (connectionUri) => {
      const schemeEnd = connectionUri.indexOf("://");
      if (schemeEnd === -1) return "";
      const afterScheme = connectionUri.slice(schemeEnd + 3);
      const pathStart = afterScheme.indexOf("/");
      if (pathStart === -1) return "";
      const path = afterScheme
        .slice(pathStart + 1)
        .split(/[?#]/)[0];
      try {
        return decodeURIComponent(path);
      } catch {
        return path;
      }
    };
    const dbNameFromUri = getDbNameFromUri(uri);

    const connection = dbNameFromUri
      ? await mongoose.connect(uri)
      : await mongoose.connect(uri, { dbName: "krishihaat" });

    if (!dbNameFromUri) {
      console.warn(
        "MONGODB_URI has no database name in its path. Defaulting to " +
          "'krishihaat'. Add /krishihaat to the URI path in .env."
      );
    }

    // Log the database Mongoose ACTUALLY selected (never a hardcoded name).
    const selectedDbName = connection.connection.name;
    console.log(
      `MongoDB connected: ${connection.connection.host}/${selectedDbName}`
    );
    return connection;
  } catch (error) {
    console.error(`MongoDB connection failed: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
