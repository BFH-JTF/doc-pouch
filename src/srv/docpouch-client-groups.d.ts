/**
 * Ambient type augmentation for the `docpouch-client` user types: the
 * RP-facing group memberships (`oidcGroups`) DocPouch stores on user
 * records and issues to relying parties via the OIDC `groups` scope.
 *
 * This concept is deliberately kept separate from the document-sharing
 * `group`/`department` fields: those decide who can read shared documents
 * on DocPouch itself, while `oidcGroups` is only ever *published* to OIDC
 * relying parties via the `groups` claim.
 *
 * Augmentation here keeps the server type-safe until the field ships in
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
    }

    interface I_UserUpdate {
        /** Replacement list of OIDC group memberships (empty array clears them). */
        oidcGroups?: string[];
    }
}
