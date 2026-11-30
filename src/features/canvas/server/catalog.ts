import "server-only";
import { database } from "@/db";
import type { UploadProfile } from "../domain/catalog";
import type { UploadRepository } from "./ports";

/** The Owner's ready Uploads in Postgres: the part of their Catalog that is theirs alone. */
export const uploadRepository: UploadRepository = {
  async ready(owner) {
    const rows = await database()
      .selectFrom("canvas.uploads")
      .select(["name", "table_name", "profile"])
      .where("owner", "=", owner)
      .where("status", "=", "ready")
      .orderBy("created_at")
      .execute();
    return rows.map((row) => ({
      name: row.name,
      tableName: row.table_name,
      // Written by the upload step as an UploadProfile.
      profile: row.profile as UploadProfile | null,
    }));
  },
};
