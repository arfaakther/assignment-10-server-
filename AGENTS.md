# CropShop Backend Project Instructions

## Project Overview
This is the backend of CropShop, a Farm-to-Home Harvest Pre-Order Platform.

The platform connects verified agricultural operators directly with buyers. Buyers can pre-order upcoming harvests, and operators manage their harvest batches.

## Technology Stack
- Node.js
- Express.js
- JavaScript (ES Modules)
- MongoDB
- Mongoose
- Better Auth authentication
- SSLCommerz payment gateway
- Google Gemini AI

## Architecture
Use a modular backend architecture.

Organize features into separate modules. Each feature should have appropriate:
- Model
- Route
- Controller
- Service
- Validation

Keep database configuration, middleware, utilities, and application configuration separate.

## User Roles
The application has three roles:
- user
- operator
- admin

Important:
- Only verified operators can create harvest batches.
- Admin manages users, operators, crops, batches, and transactions.
- Buyers can access only their own orders and payments.
- Operators can access only their own batches and related orders.

## Business Rules
1. Only active crops can be used when creating batches.
2. Buyers can order only open batches.
3. Validate order quantity on the server.
4. Calculate order totals on the server. Never trust client-provided amounts.
5. Reduce available batch inventory only after successful payment validation.
6. Prevent overselling using atomic MongoDB updates.
7. Only allow batch editing while its status is open.
8. Do not delete crops that are already used by batches.
9. Validate every payment through the payment gateway before confirming an order.
10. Follow the defined batch and order status transitions.

## Security Rules
- Never expose secrets or API keys.
- Use environment variables for credentials.
- Validate and sanitize incoming data.
- Implement authentication and role-based authorization.
- Never trust user IDs, emails, roles, or payment amounts supplied by the client without server-side verification.
- Configure CORS for the frontend origin.
- Protect admin and operator routes.
- Keep the Gemini API key on the backend only.

## Coding Rules
1. Inspect existing project files before making changes.
2. Reuse existing functions and utilities.
3. Do not overwrite working code unnecessarily.
4. Use clean, beginner-friendly JavaScript.
5. Use async/await and proper error handling.
6. Keep controllers, services, and models organized.
7. Avoid unnecessary dependencies.
8. Do not create duplicate database connections.
9. Do not use fake authentication or payment validation.
10. Never commit `.env` files.

## Development Rules
- Implement one feature at a time.
- Explain which files will be created or modified.
- Test API endpoints after implementation.
- Check for errors before finishing.
- Do not implement unrelated features without permission.
- Follow the existing project structure whenever possible.

## Important Instruction
Before implementing any feature, inspect the existing backend code and understand the current architecture. Do not make major architectural changes without asking first.