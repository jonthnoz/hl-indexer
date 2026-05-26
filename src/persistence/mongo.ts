import mongoose from 'mongoose';

/** Connect the default mongoose connection. */
export async function connectMongo(uri: string): Promise<void> {
  await mongoose.connect(uri);
}

/** Disconnect the default mongoose connection. */
export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
