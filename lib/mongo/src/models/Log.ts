import mongoose, { type Document, type Model, Schema, type Types } from "mongoose";

export interface ILog extends Document {
  appId: string;
  line: string;
  stream: "stdout" | "stderr" | "system";
  timestamp: Date;
}

const logSchema = new Schema<ILog>(
  {
    appId: { type: String, required: true, index: true },
    line: { type: String, required: true },
    stream: { type: String, enum: ["stdout", "stderr", "system"], default: "stdout" },
    timestamp: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

export const Log: Model<ILog> =
  mongoose.models.Log ?? mongoose.model<ILog>("Log", logSchema);
