import { apiFetch } from "@/api/client";
import { createPasswordResetApi } from "@/passwordReset/passwordResetApi";

export const passwordResetApi = createPasswordResetApi(apiFetch);
