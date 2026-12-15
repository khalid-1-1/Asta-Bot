
import { ErrorCodes, sanitizeErrorMessage } from "../../core/account/errors.js";
import { SupervisorUnavailableError } from "./supervisor-client.js";

export function mapAccountError(e, fallbackMessage = "Account operation failed", fallbackStatus = 400) {
    if (e instanceof SupervisorUnavailableError) {
        return { status: 503, code: "SUPERVISOR_UNAVAILABLE", message: "The Supervisor is not reachable right now - accounts cannot be managed until it's running." };
    }
    switch (e?.code) {
        case ErrorCodes.ACCOUNT_NOT_FOUND:
            return { status: 404, code: e.code, message: "Account not found" };
        case ErrorCodes.ACCOUNT_OFFLINE:
            return { status: 409, code: e.code, message: "Account offline" };
        case ErrorCodes.ACCOUNT_ALREADY_RUNNING:
            return { status: 409, code: e.code, message: "This account is already running" };
        case ErrorCodes.WORKER_TIMEOUT:
            return { status: 504, code: e.code, message: "Request timeout" };
        case ErrorCodes.SUPERVISOR_TIMEOUT:
            return { status: 504, code: e.code, message: "Request timeout - the operation may still be in progress" };
        case ErrorCodes.WORKER_EXITED:
            return { status: 503, code: e.code, message: "Worker unavailable" };
        case ErrorCodes.WORKER_BUSY:
            return { status: 503, code: e.code, message: "Worker is busy - try again shortly" };
        case ErrorCodes.WORKER_ERROR:
            return { status: 502, code: e.code, message: "The account's worker reported an error" };
        case ErrorCodes.BAD_REQUEST:
            return { status: 400, code: e.code, message: sanitizeErrorMessage(e.message) };
        case ErrorCodes.ACCOUNT_LIMIT:
            return { status: 503, code: e.code, message: "The service is at capacity right now - please try again later" };
        case ErrorCodes.PAIRING_BLOCKED: {
            const text = {
                invalid_number: "Enter your full phone number with the country code (digits only)",
                protected_number: "This number can't be used for a new bot",
                number_in_use: "This number can't be used for a new bot",
                security_code_required: "A valid security code is required for this number",
                security_code_rejected: "The security code is not valid",
                too_many_attempts: "Too many attempts - please wait a few minutes",
                not_authorized: "This number can't be used for a new bot",
                authorization_revoked: "This number can't be used for a new bot",
            };
            const status = e.reason === "too_many_attempts" ? 429 : e.reason === "invalid_number" || e.reason === "security_code_required" || e.reason === "security_code_rejected" ? 400 : 403;
            return { status, code: e.code, message: text[e.reason] || "This number can't be used for a new bot" };
        }
        case ErrorCodes.OWNER_HAS_ACCOUNT:
            return { status: 409, code: e.code, message: "This user already has a bot account" };
        default:

            return { status: fallbackStatus, code: "ERROR", message: sanitizeErrorMessage(e?.message) || fallbackMessage };
    }
}

export function mapAccountErrorForUser(e, fallbackMessage = "Something went wrong - please try again", fallbackStatus = 400) {
    const mapped = mapAccountError(e, fallbackMessage, fallbackStatus);
    return mapped.code === "ERROR" ? { status: mapped.status, code: mapped.code, message: fallbackMessage } : mapped;
}

export default { mapAccountError, mapAccountErrorForUser };
