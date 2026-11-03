import mongoose, { type Document, type Model, Schema } from "mongoose";

export type SubscriptionStatus = "active" | "expired" | "cancelled";

export interface ISubscription extends Document {
  userId: string;
  email: string;
  status: SubscriptionStatus;
  paidAt: Date;
  expiresAt: Date;
  amount: number;
  currency: string;
  paymentId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const subscriptionSchema = new Schema<ISubscription>(
  {
    userId: { type: String, required: true, index: true },
    email: { type: String, required: true },
    status: { type: String, enum: ["active", "expired", "cancelled"], default: "active" },
    paidAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: "KES" },
    paymentId: { type: String },
  },
  { timestamps: true }
);

subscriptionSchema.index({ userId: 1, status: 1 });
subscriptionSchema.index({ expiresAt: 1 });

export const Subscription: Model<ISubscription> =
  mongoose.models.Subscription ??
  mongoose.model<ISubscription>("Subscription", subscriptionSchema);
