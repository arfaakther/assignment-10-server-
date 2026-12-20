import { env } from "./config/env.js";
import connectDB from "./config/database.js";

const startServer = async () => {
  // Connect to MongoDB first, then load the app. Better Auth (loaded via
  // app.js) reuses this same Mongoose connection, so the connection must
  // exist before the auth instance is created. Still only ONE connection.
  await connectDB(env.MONGODB_URI);
  const { default: app } = await import("./app.js");

  const server = app.listen(env.PORT, () => {
    console.log(
      `Server running in ${env.NODE_ENV} mode on port ${env.PORT}`
    );
    console.log(`Health check: http://localhost:${env.PORT}/api/health`);
    console.log(`Auth check: http://localhost:${env.PORT}/api/auth/ok`);
  });

  server.on("error", (error) => {
    console.error(`Server failed to start: ${error.message}`);
    process.exit(1);
  });
};

startServer();
