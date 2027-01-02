<template>
  <v-dialog v-model="dialogVisible" max-width="900px" persistent>
    <v-card>
      <v-card-title class="headline bg-blue-darken-2 d-flex align-center">
        <v-icon start>mdi-shield-key</v-icon>
        OIDC Applications
        <v-spacer></v-spacer>
        <v-btn icon variant="text" @click="closeDialog">
          <v-icon>mdi-close</v-icon>
        </v-btn>
      </v-card-title>

      <v-card-text>
        <v-alert v-if="errorMessage" class="mb-4" type="error" variant="tonal">
          {{ errorMessage }}
        </v-alert>

        <v-alert v-if="successMessage" class="mb-4" type="success" variant="tonal">
          {{ successMessage }}
        </v-alert>

        <v-tabs v-model="activeTab" color="primary">
          <v-tab value="applications">
            <v-icon start>mdi-application-brackets</v-icon>
            Applications ({{ clients.length }})
          </v-tab>
          <v-tab value="tokens">
            <v-icon start>mdi-ticket</v-icon>
            Registration Tokens ({{ registrationTokens.length }})
          </v-tab>
        </v-tabs>

        <!-- Applications tab -->
        <v-window v-model="activeTab">
          <v-window-item value="applications">
            <div class="d-flex align-center mt-4 mb-2">
              <div class="text-subtitle-1">
                Registered applications
              </div>
              <v-spacer></v-spacer>
              <v-btn color="primary" prepend-icon="mdi-plus" size="small" variant="flat"
                     @click="openCreateClient">
                Register application
              </v-btn>
            </div>

            <p class="text-body-2 text-medium-emphasis mb-2">
              OIDC applications (clients) that may sign in against this DocPouch instance.
              Register here, or let third parties register dynamically with a registration token
              (RFC 7591) and review them in this list.
            </p>

            <v-list v-if="clients.length > 0" class="border rounded" density="compact">
              <v-list-item v-for="client in clients" :key="client.clientId" class="mb-1">
                <template v-slot:prepend>
                  <v-icon :color="client.builtin ? 'primary' : 'teal'">mdi-application-brackets</v-icon>
                </template>
                <v-list-item-title class="d-flex align-center">
                  {{ client.clientName || client.clientId }}
                  <v-chip v-if="client.builtin" class="ml-2" color="primary" size="x-small" variant="flat">
                    Built-in
                  </v-chip>
                </v-list-item-title>
                <v-list-item-subtitle>
                  <span class="mr-3">
                    <v-icon class="mr-1" size="small">mdi-identifier</v-icon>
                    {{ client.clientId }}
                  </span>
                  <v-chip :color="client.tokenEndpointAuthMethod === 'none' ? 'default' : 'warning'"
                          class="mr-3" size="x-small" variant="flat">
                    {{ client.tokenEndpointAuthMethod === 'none' ? 'Public (PKCE)' : 'Confidential' }}
                  </v-chip>
                  <span v-if="client.createdAt">
                    <v-icon class="mr-1" size="small">mdi-clock-outline</v-icon>
                    Registered {{ formatDate(client.createdAt) }}
                  </span>
                </v-list-item-subtitle>
                <div class="text-caption text-medium-emphasis mt-1">
                  <div v-for="uri in client.redirectUris" :key="uri" class="text-truncate">
                    <v-icon class="mr-1" size="x-small">mdi-login-variant</v-icon>
                    {{ uri }}
                  </div>
                  <div v-for="uri in client.postLogoutRedirectUris" :key="'post-' + uri" class="text-truncate">
                    <v-icon class="mr-1" size="x-small">mdi-logout-variant</v-icon>
                    {{ uri }}
                  </div>
                </div>
                <template v-slot:append>
                  <v-btn v-if="!client.builtin && client.tokenEndpointAuthMethod && client.tokenEndpointAuthMethod !== 'none'"
                         color="warning" icon="mdi-key-change" size="small" title="Rotate client secret"
                         variant="text" @click="rotateClientSecret(client)"></v-btn>
                  <v-btn v-if="!client.builtin" color="primary" icon="mdi-pencil" size="small"
                         variant="text" @click="openEditClient(client)"></v-btn>
                  <v-btn v-if="!client.builtin" color="error" icon="mdi-delete" size="small"
                         variant="text" @click="deleteClient(client)"></v-btn>
                </template>
              </v-list-item>
            </v-list>

            <v-alert v-else class="mt-2" type="info" variant="tonal">
              No OIDC applications registered yet.
            </v-alert>
          </v-window-item>

          <!-- Registration tokens tab -->
          <v-window-item value="tokens">
            <div class="d-flex align-center mt-4 mb-2">
              <div class="text-subtitle-1">
                Dynamic registration tokens
              </div>
              <v-spacer></v-spacer>
              <v-btn color="primary" prepend-icon="mdi-ticket-plus" size="small" variant="flat"
                     @click="openCreateToken">
                Mint token
              </v-btn>
            </div>

            <p class="text-body-2 text-medium-emphasis mb-2">
              RFC 7591 initial access tokens. Anyone holding one can register a client at
              POST /oidc/reg — hand them to integrators instead of sharing your admin account,
              and revoke when done. The bootstrap token comes from the OIDC_REGISTRATION_TOKEN
              environment variable.
            </p>

            <v-list v-if="registrationTokens.length > 0" class="border rounded" density="compact">
              <v-list-item v-for="token in registrationTokens" :key="token.token" class="mb-1">
                <template v-slot:prepend>
                  <v-icon :color="token.bootstrap ? 'primary' : 'teal'">mdi-ticket</v-icon>
                </template>
                <v-list-item-title>
                  {{ token.label || token.token }}
                  <v-chip v-if="token.bootstrap" class="ml-2" color="primary" size="x-small" variant="flat">
                    Bootstrap
                  </v-chip>
                </v-list-item-title>
                <v-list-item-subtitle>
                  <span class="mr-3">
                    <v-icon class="mr-1" size="small">mdi-ticket-outline</v-icon>
                    {{ token.token }}
                  </span>
                  <span class="mr-3">
                    <v-icon class="mr-1" size="small">mdi-clock-outline</v-icon>
                    Created {{ formatDate(token.createdAt) }}
                  </span>
                  <span v-if="token.expiresAt">
                    <v-icon class="mr-1" size="small">mdi-calendar-clock</v-icon>
                    Expires {{ formatDate(token.expiresAt) }}
                  </span>
                  <span v-else>
                    <v-chip color="success" size="x-small" variant="flat">Never expires</v-chip>
                  </span>
                </v-list-item-subtitle>
                <template v-slot:append>
                  <v-btn color="error" icon="mdi-delete" size="small" variant="text"
                         @click="revokeToken(token)"></v-btn>
                </template>
              </v-list-item>
            </v-list>

            <v-alert v-else class="mt-2" type="info" variant="tonal">
              No registration tokens (dynamic registration is closed).
            </v-alert>
          </v-window-item>
        </v-window>

        <!-- Create/edit application form -->
        <v-form v-if="clientFormVisible" ref="clientForm" v-model="clientFormValid" class="mt-4 border rounded pa-4">
          <div class="text-subtitle-1 mb-2">
            {{ editingClient ? 'Edit application' : 'Register application' }}
          </div>
          <v-row>
            <v-col v-if="!editingClient" cols="12" sm="5">
              <v-text-field
                  v-model="clientFormData.clientId"
                  density="compact"
                  hint="Optional, leave empty to auto-generate"
                  label="Client ID"
                  persistent-hint
                  variant="outlined"
              ></v-text-field>
            </v-col>
            <v-col :cols="editingClient ? 12 : 7" sm="12">
              <v-text-field
                  v-model="clientFormData.clientName"
                  density="compact"
                  label="Application name"
                  variant="outlined"
              ></v-text-field>
            </v-col>
            <v-col cols="12">
              <v-textarea
                  v-model="clientFormData.redirectUris"
                  density="compact"
                  hint="One redirect URI per line. https is required (plain http is only allowed for localhost)."
                  label="Redirect URIs"
                  persistent-hint
                  rows="3"
                  variant="outlined"
              ></v-textarea>
            </v-col>
            <v-col cols="12">
              <v-textarea
                  v-model="clientFormData.postLogoutRedirectUris"
                  density="compact"
                  hint="One post-logout redirect URI per line, optional."
                  label="Post-logout redirect URIs (optional)"
                  rows="2"
                  variant="outlined"
              ></v-textarea>
            </v-col>
            <v-col cols="12" sm="6">
              <v-select
                  v-model="clientFormData.tokenEndpointAuthMethod"
                  :items="authMethodOptions"
                  density="compact"
                  hint="Public clients use PKCE only. Confidential clients authenticate with a server-generated secret (shown once)."
                  label="Authentication method"
                  persistent-hint
                  variant="outlined"
              ></v-select>
            </v-col>
            <v-col v-if="!editingClient" cols="12" sm="6">
              <v-switch
                  v-model="clientFormData.allowOfflineAccess"
                  color="primary"
                  density="compact"
                  hide-details
                  label="Allow offline access (refresh tokens for this application)"
              ></v-switch>
            </v-col>
          </v-row>
          <div class="d-flex mt-2">
            <v-spacer></v-spacer>
            <v-btn class="mr-2" variant="text" @click="cancelClientForm">Cancel</v-btn>
            <v-btn
                :disabled="!clientFormValid || linesOf(clientFormData.redirectUris).length === 0"
                :loading="clientFormLoading"
                color="primary"
                variant="flat"
                @click="submitClientForm"
            >
              {{ editingClient ? 'Save changes' : 'Register' }}
            </v-btn>
          </div>
        </v-form>

        <!-- Mint registration token form -->
        <v-form v-if="tokenFormVisible" ref="tokenForm" v-model="tokenFormValid" class="mt-4 border rounded pa-4">
          <div class="text-subtitle-1 mb-2">Mint registration token</div>
          <v-row align="center">
            <v-col cols="12" sm="6">
              <v-text-field
                  v-model="tokenFormData.label"
                  density="compact"
                  hint="A descriptive name to identify this token"
                  label="Label (optional)"
                  persistent-hint
                  variant="outlined"
              ></v-text-field>
            </v-col>
            <v-col cols="12" sm="4">
              <v-select
                  v-model="tokenFormData.expirySelection"
                  :items="expiryOptions"
                  density="compact"
                  label="Expiry"
                  variant="outlined"
              ></v-select>
            </v-col>
            <v-col cols="12" sm="2">
              <v-btn
                  :disabled="!tokenFormValid"
                  :loading="tokenFormLoading"
                  block
                  color="primary"
                  variant="flat"
                  @click="submitTokenForm"
              >
                Mint
              </v-btn>
            </v-col>
          </v-row>
        </v-form>

        <!-- Shown exactly once: minted token -->
        <div v-if="mintedToken" class="mt-4">
          <v-alert type="warning" variant="tonal">
            <strong>Copy this token now!</strong> You will not be able to see it again.
            <v-text-field
                v-model="mintedToken"
                append-inner-icon="mdi-content-copy"
                class="mt-2"
                density="compact"
                readonly
                variant="outlined"
                @click:append-inner="copyMintedToken"
            ></v-text-field>
          </v-alert>
        </div>

        <!-- Shown exactly once: generated client secret -->
        <div v-if="mintedSecret" class="mt-4">
          <v-alert type="warning" variant="tonal">
            <strong>Copy this client secret now!</strong> You will not be able to see it again.
            Hand it to the application operator together with the client ID
            <code>{{ secretClientId }}</code>. Rotate it any time from the application list.
            <v-text-field
                v-model="mintedSecret"
                append-inner-icon="mdi-content-copy"
                class="mt-2"
                density="compact"
                readonly
                variant="outlined"
                @click:append-inner="copyMintedSecret"
            ></v-text-field>
          </v-alert>
        </div>
      </v-card-text>

      <v-card-actions>
        <v-spacer></v-spacer>
        <v-btn color="primary" @click="closeDialog">Done</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script lang="ts" setup>
import {ref, watch} from 'vue';
import type DbPouchClient from 'docpouch-client';

interface I_OidcClientListItem {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  tokenEndpointAuthMethod?: string;
  allowedScopes?: string;
  createdAt?: number;
  builtin: boolean;
}

interface I_RegistrationTokenListItem {
  token: string;
  label?: string;
  createdAt?: number;
  expiresAt?: number;
  bootstrap: boolean;
}

const props = defineProps<{
  show: boolean;
  apiClient: DbPouchClient;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
}>();

const dialogVisible = ref(props.show);
const activeTab = ref('applications');

const clients = ref<I_OidcClientListItem[]>([]);
const registrationTokens = ref<I_RegistrationTokenListItem[]>([]);

const errorMessage = ref('');
const successMessage = ref('');

const clientForm = ref();
const clientFormValid = ref(false);
const clientFormVisible = ref(false);
const clientFormLoading = ref(false);
const editingClient = ref<I_OidcClientListItem | null>(null);
const clientFormData = ref<{clientId: string, clientName: string, redirectUris: string, postLogoutRedirectUris: string, allowOfflineAccess: boolean, tokenEndpointAuthMethod: string}>({
  clientId: '',
  clientName: '',
  redirectUris: '',
  postLogoutRedirectUris: '',
  allowOfflineAccess: false,
  tokenEndpointAuthMethod: 'none',
});

const tokenForm = ref();
const tokenFormValid = ref(false);
const tokenFormVisible = ref(false);
const tokenFormLoading = ref(false);
const tokenFormData = ref<{label: string, expirySelection: string}>({label: '', expirySelection: 'never'});
const mintedToken = ref<string | null>(null);
const mintedSecret = ref<string | null>(null);
const secretClientId = ref('');

const expiryOptions = [
  {title: 'Never expires', value: 'never'},
  {title: '30 days', value: '30'},
  {title: '90 days', value: '90'},
  {title: '180 days', value: '180'},
  {title: '365 days', value: '365'},
];

const authMethodOptions = [
  {title: 'Public (PKCE, no secret)', value: 'none'},
  {title: 'Confidential — HTTP Basic (client_secret_basic)', value: 'client_secret_basic'},
  {title: 'Confidential — POST body (client_secret_post)', value: 'client_secret_post'},
];

watch(() => props.show, (newValue) => {
  dialogVisible.value = newValue;
  if (newValue) {
    resetForms();
    loadClients();
    loadRegistrationTokens();
  }
});

watch(dialogVisible, (newValue) => {
  emit('update:show', newValue);
});

function resetForms() {
  errorMessage.value = '';
  successMessage.value = '';
  mintedToken.value = null;
  mintedSecret.value = null;
  secretClientId.value = '';
  cancelClientForm();
  cancelTokenForm();
}

function linesOf(value: string): string[] {
  return value
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0);
}

async function loadClients() {
  try {
    const response = await fetch('/api/oidc-clients', {
      headers: {'Authorization': `Bearer ${props.apiClient.getToken()}`}
    });
    if (response.status === 401 || response.status === 403) {
      errorMessage.value = 'Only administrators can manage OIDC applications';
      return;
    }
    if (response.ok) {
      clients.value = await response.json();
    }
  } catch (error) {
    console.error('Failed to load OIDC clients:', error);
    errorMessage.value = 'Failed to load OIDC applications';
  }
}

async function createClient() {
  clientFormLoading.value = true;
  try {
    const payload = {
      clientId: clientFormData.value.clientId.trim() || undefined,
      clientName: clientFormData.value.clientName.trim() || undefined,
      redirectUris: linesOf(clientFormData.value.redirectUris),
      postLogoutRedirectUris: linesOf(clientFormData.value.postLogoutRedirectUris).length
          ? linesOf(clientFormData.value.postLogoutRedirectUris)
          : undefined,
      allowOfflineAccess: clientFormData.value.allowOfflineAccess || undefined,
      tokenEndpointAuthMethod: clientFormData.value.tokenEndpointAuthMethod,
    };
    const response = await fetch('/api/oidc-clients', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${props.apiClient.getToken()}`
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to register application');
    }

    const result = await response.json();
    showClientSecret(result);
    successMessage.value = 'Application registered';
    cancelClientForm();
    await loadClients();
    setTimeout(() => {
      successMessage.value = '';
    }, 3000);
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to register application';
    console.error('Error registering application:', error);
  } finally {
    clientFormLoading.value = false;
  }
}

async function updateClient() {
  if (!editingClient.value) return;
  clientFormLoading.value = true;
  try {
    const payload: any = {
      redirectUris: linesOf(clientFormData.value.redirectUris),
    };
    if (clientFormData.value.clientName.trim()) {
      payload.clientName = clientFormData.value.clientName.trim();
    }
    if (linesOf(clientFormData.value.postLogoutRedirectUris).length) {
      payload.postLogoutRedirectUris = linesOf(clientFormData.value.postLogoutRedirectUris);
    }
    if (clientFormData.value.tokenEndpointAuthMethod !== (editingClient.value.tokenEndpointAuthMethod ?? 'none')) {
      payload.tokenEndpointAuthMethod = clientFormData.value.tokenEndpointAuthMethod;
    }
    const response = await fetch(`/api/oidc-clients/${encodeURIComponent(editingClient.value.clientId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${props.apiClient.getToken()}`
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to update application');
    }

    const result = await response.json();
    showClientSecret(result);
    successMessage.value = 'Application updated';
    cancelClientForm();
    await loadClients();
    setTimeout(() => {
      successMessage.value = '';
    }, 3000);
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to update application';
    console.error('Error updating application:', error);
  } finally {
    clientFormLoading.value = false;
  }
}

function openCreateClient() {
  editingClient.value = null;
  clientFormData.value = {clientId: '', clientName: '', redirectUris: '', postLogoutRedirectUris: '', allowOfflineAccess: false, tokenEndpointAuthMethod: 'none'};
  clientFormVisible.value = true;
  tokenFormVisible.value = false;
  mintedToken.value = null;
  mintedSecret.value = null;
}

function openEditClient(client: I_OidcClientListItem) {
  editingClient.value = client;
  clientFormData.value = {
    clientId: client.clientId,
    clientName: client.clientName || '',
    redirectUris: client.redirectUris.join('\n'),
    postLogoutRedirectUris: client.postLogoutRedirectUris.join('\n'),
    allowOfflineAccess: false,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod ?? 'none',
  };
  clientFormVisible.value = true;
  tokenFormVisible.value = false;
  mintedToken.value = null;
  mintedSecret.value = null;
}

function cancelClientForm() {
  editingClient.value = null;
  clientFormVisible.value = false;
  clientFormData.value = {clientId: '', clientName: '', redirectUris: '', postLogoutRedirectUris: '', allowOfflineAccess: false, tokenEndpointAuthMethod: 'none'};
  clientFormLoading.value = false;
}

function submitClientForm() {
  if (linesOf(clientFormData.value.redirectUris).length === 0) return;
  if (editingClient.value) {
    updateClient();
  } else {
    createClient();
  }
}

async function deleteClient(client: I_OidcClientListItem) {
  if (!confirm(`Revoke the application '${client.clientName || client.clientId}'? Users can no longer sign in with it.`)) return;

  errorMessage.value = '';
  try {
    const response = await fetch(`/api/oidc-clients/${encodeURIComponent(client.clientId)}`, {
      method: 'DELETE',
      headers: {'Authorization': `Bearer ${props.apiClient.getToken()}`}
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to delete application');
    }

    successMessage.value = 'Application revoked';
    await loadClients();
    setTimeout(() => {
      successMessage.value = '';
    }, 3000);
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to delete application';
    console.error('Error deleting application:', error);
  }
}

async function loadRegistrationTokens() {
  try {
    const response = await fetch('/api/oidc-registration-tokens', {
      headers: {'Authorization': `Bearer ${props.apiClient.getToken()}`}
    });
    if (response.ok) {
      registrationTokens.value = await response.json();
    }
  } catch (error) {
    console.error('Failed to load registration tokens:', error);
  }
}

function openCreateToken() {
  tokenFormData.value = {label: '', expirySelection: 'never'};
  tokenFormVisible.value = true;
  clientFormVisible.value = false;
  mintedToken.value = null;
  mintedSecret.value = null;
}

function cancelTokenForm() {
  tokenFormVisible.value = false;
  tokenFormData.value = {label: '', expirySelection: 'never'};
  tokenFormLoading.value = false;
}

async function mintToken() {
  tokenFormLoading.value = true;
  try {
    const expiresInDays = tokenFormData.value.expirySelection === 'never' ? undefined : parseInt(tokenFormData.value.expirySelection);
    const response = await fetch('/api/oidc-registration-tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${props.apiClient.getToken()}`
      },
      body: JSON.stringify({
        label: tokenFormData.value.label.trim() || undefined,
        expiresInDays
      })
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to mint registration token');
    }

    const result = await response.json();
    mintedToken.value = result.token;
    cancelTokenForm();
    await loadRegistrationTokens();
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to mint registration token';
    console.error('Error minting registration token:', error);
  } finally {
    tokenFormLoading.value = false;
  }
}

function submitTokenForm() {
  mintToken();
}

async function revokeToken(token: I_RegistrationTokenListItem) {
  errorMessage.value = '';
  try {
    const response = await fetch(`/api/oidc-registration-tokens/${encodeURIComponent(token.token)}`, {
      method: 'DELETE',
      headers: {'Authorization': `Bearer ${props.apiClient.getToken()}`}
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to revoke registration token');
    }

    successMessage.value = 'Registration token revoked';
    await loadRegistrationTokens();
    setTimeout(() => {
      successMessage.value = '';
    }, 3000);
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to revoke registration token';
    console.error('Error revoking registration token:', error);
  }
}

function copyMintedToken() {
  if (mintedToken.value) {
    navigator.clipboard.writeText(mintedToken.value);
  }
}

/** Displays a one-time client secret from a create/update/rotate response. */
function showClientSecret(result: any) {
  if (result?.clientSecret) {
    mintedSecret.value = result.clientSecret;
    secretClientId.value = result.clientId || '';
  }
}

async function rotateClientSecret(client: I_OidcClientListItem) {
  if (!confirm(`Rotate the client secret of '${client.clientName || client.clientId}'? The previous secret stops working immediately.`)) return;

  errorMessage.value = '';
  try {
    const response = await fetch(`/api/oidc-clients/${encodeURIComponent(client.clientId)}/rotate-secret`, {
      method: 'POST',
      headers: {'Authorization': `Bearer ${props.apiClient.getToken()}`}
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to rotate client secret');
    }

    const result = await response.json();
    showClientSecret(result);
    await loadClients();
  } catch (error: any) {
    errorMessage.value = error.message || 'Failed to rotate client secret';
    console.error('Error rotating client secret:', error);
  }
}

function copyMintedSecret() {
  if (mintedSecret.value) {
    navigator.clipboard.writeText(mintedSecret.value);
  }
}

function formatDate(timestamp?: number): string {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

function closeDialog() {
  dialogVisible.value = false;
}
</script>
