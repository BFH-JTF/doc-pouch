/**
 * Ambient type augmentation for the `docpouch-client` user types: the
 * RP-facing group memberships (`oidcGroups`) DocPouch stores on user
 * records and issues to relying parties via the OIDC `groups` scope, plus
 * the record timestamps NeDB stamps on the users collection (consumed by
 * the OIDC `updated_at` profile claim).
 *
 * The `oidcGroups` concept is deliberately kept separate from the
 * document-sharing `group`/`department` fields: those decide who can read
 * shared documents on DocPouch itself, while `oidcGroups` is only ever
 * *published* to OIDC relying parties via the `groups` claim.
 *
 * Augmentation here keeps the server type-safe until the fields ship in
 * the upstream docpouch-client package.
 */
import type {I_UserCreation, I_UserEntry, I_UserUpdate} from 'docpouch-client';

declare module 'docpouch-client' {
    interface I_UserCreation {
        /** Group memberships handed to OIDC relying parties via the `groups` scope (distinct from the document-sharing `group` field). */
        oidcGroups?: string[];
    }

    interface I_UserEntry {
        /** Group memberships handed to OIDC relying parties via the `groups` scope (distinct from the document-sharing `group` field). */
        oidcGroups?: string[];
        /** Record creation time (NeDB timestampData); absent for users created before timestamps were introduced. */
        createdAt?: Date;
        /** Record last-modification time (NeDB timestampData); feeds the OIDC `updated_at` claim. */
        updatedAt?: Date;
    }

    interface I_UserUpdate {
        /** Replacement list of OIDC group memberships (empty array clears them). */
        oidcGroups?: string[];
    }
}
