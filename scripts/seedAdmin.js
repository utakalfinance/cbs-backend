
import dotenv from "dotenv";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import User from "../src/models/user.model.js";

dotenv.config();

const seedAdmin = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);

    const email = process.env.SEED_ADMIN_EMAIL?.toLowerCase().trim();
    const password = process.env.SEED_ADMIN_PASSWORD;
    const name = process.env.SEED_ADMIN_NAME;

    if (!email || !password || !name || password.length < 6) {
      throw new Error(
        "Provide admin name, email and a password of at least 6 characters"
      );
    }

    const existingAdmin = await User.findOne({
      role: "super_admin",
    });

    if (existingAdmin) {
      throw new Error("A Super Admin already exists");
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    await User.create({
      name,
      email,
      password: hashedPassword,
      role: "super_admin",
      status: "active",
    });

    console.log("Initial Super Admin created successfully");
  } catch (error) {
    console.error("Admin seeding failed:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

seedAdmin();
