<template>
  <v-dialog v-model="dialogVisible" max-width="700px" persistent>
    <v-card>
      <v-card-title class="headline bg-blue-darken-2 d-flex align-center">
        <v-icon start>mdi-fingerprint</v-icon>
        Passkey Management
        <v-spacer></v-spacer>
        <v-btn icon variant="text" @click="closeDialog">
          <v-icon>mdi-close</v-icon>
        </v-btn>
      </v-card-title>

      <v-card-text>
        <v-alert v-if="errorMessage" class="mb-4" type="error" variant="tonal">
          {{ errorMessage }}
        </v-alert>

        <v-alert v-if="successMessage" class="mb-4" type="success" variant="tonal" closable>
          {{ successMessage }}
        </v-alert>

        <v-alert v-if="!browserSupported" class="mb-4" type="info" variant="tonal">
          This browser does not support passkeys (WebAuthn). You can still view existing
          passkeys, but enrollment requires a browser with platform authenticator support
          (Touch ID, Windows Hello, or a hardware security key).
        </v-alert>

        <v-form v-if="browserSupported" ref="form" v-model="formValid" @submit.prevent="enrollPasskey">
          <v-row align="center">
            <v-col cols="12" sm="9">
              <v-text-field
                  v-model="newPasskeyName"
                  :rules="nameRules"
                  density="compact"
                  hint="A descriptive name to identify this passkey"
                  label="Passkey Name"
                  persistent-hint
                  placeholder="e.g., Work Laptop, Phone"
                  variant="outlined"
              ></v-text-field>
            </v-col>
            <v-col cols="12" sm="3">
              <v-btn
                  :disabled="!formValid || newPasskeyName.trim().length === 0"
                  :loading="isEnrolling"
                  block
                  color="primary"
                  type="submit"
              >
                Add Passkey
              </v-btn>
            </v-col>
          </v-row>
        </v-form>

        <v-list class="mt-4" density="compact">
          <v-alert v-if="passkeys.length === 0 && !loading" type="info" variant="tonal">
            No passkeys enrolled yet. Add one above to sign in without a password.
          </v-alert>
          <template v-for="(passkey, index) in passkeys" :key="passkey._id">
            <v-list-item>
              <template v-slot:prepend>
                <v-icon>mdi-identifier</v-icon>
              </template>

              <template v-if="editingId === passkey._id">
                <v-list-item-title class="d-flex align-center">
                  <v-text-field
                      v-model="editName"
                      autofocus
                      density="compact"
                      hide-details
                      label="Passkey name"
                      variant="outlined"
                      @keyup.enter="saveRename(passkey)"
                      @keyup.escape="cancelRename"
                  ></v-text-field>
                  <v-btn class="ml-2" color="primary" icon size="small" variant="text" @click="saveRename(passkey)">
                    <v-icon>mdi-check</v-icon>
                  </v-btn>
                  <v-btn icon size="small" variant="text" @click="cancelRename">
                    <v-icon>mdi-close</v-icon>
                  </v-btn>
                </v-list-item-title>
              </template>

              <template v-else>
                <v-list-item-title>{{ passkey.name }}</v-list-item-title>
                <v-list-item-subtitle>
                  Added {{ formatDate(passkey.createdAt) }}
                  <span v-if="passkey.lastUsedAt"> · Last used {{ formatDate(passkey.lastUsedAt) }}</span>
                  <span v-if="passkey.backedUp"> · Synced</span>
                  <span v-else-if="passkey.deviceType === 'singleDevice'"> · Device-bound</span>
                </v-list-item-subtitle>
              </template>

              <template v-slot:append>
                <template v-if="editingId !== passkey._id">
                  <v-icon class="mr-2" size="small" @click="startRename(passkey)">mdi-pencil</v-icon>
                  <v-icon size="small" @click="confirmDelete = passkey">mdi-delete</v-icon>
                </template>
              </template>
            </v-list-item>
            <v-divider v-if="index < passkeys.length - 1"></v-divider>
          </template>
        </v-list>
      </v-card-text>

      <v-card-actions class="justify-end">
        <v-btn @click="closeDialog">Close</v-btn>
      </v-card-actions>
    </v-card>

    <v-dialog v-model="confirmDeleteVisible" max-width="420px">
      <v-card>
        <v-card-title>Delete passkey?</v-card-title>
        <v-card-text>
          The passkey <strong>{{ confirmDelete?.name }}</strong> will no longer be able to sign in
          to your account. This cannot be undone.
        </v-card-text>
        <v-card-actions class="justify-end">
          <v-btn @click="confirmDelete = null">Cancel</v-btn>
          <v-btn :loading="isDeleting" color="error" @click="deletePasskey(confirmDelete!)">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-dialog>
</template>

<script lang="ts" setup>
import { ref, watch, onMounted, computed } from 'vue';
import { startRegistration } from '@simplewebauthn/browser';
import DbPouchClient from "docpouch-client";
import type {I_PasskeySummary} from "../../../types.js";

const props = defineProps<{
  show: boolean;
  apiClient: DbPouchClient;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  'changed': [];
}>();

const dialogVisible = ref(props.show);
const passkeys = ref<I_PasskeySummary[]>([]);
const newPasskeyName = ref('');
const errorMessage = ref('');
const successMessage = ref('');
const isEnrolling = ref(false);
const isDeleting = ref(false);
const formValid = ref(false);
const loading = ref(false);
const browserSupported = ref(true);
const editingId = ref<string | null>(null);
const editName = ref('');
const confirmDelete = ref<I_PasskeySummary | null>(null);
const confirmDeleteVisible = computed({
    get: () => confirmDelete.value !== null,
    set: (value: boolean) => {
        if (!value) confirmDelete.value = null;
    },
});

const nameRules = [
  (v: string) => !!v || 'Name is required',
  (v: string) => v.length >= 2 || 'Name must be at least 2 characters',
  (v: string) => v.length <= 100 || 'Name must be less than 100 characters',
];

onMounted(() => {
  browserSupported.value = typeof window !== 'undefined'
      && typeof window.PublicKeyCredential !== 'undefined'
      && !!navigator.credentials;
});

watch(() => props.show, (newValue) => {
  dialogVisible.value = newValue;
  if (newValue) {
    loadPasskeys();
    errorMessage.value = '';
    successMessage.value = '';
    newPasskeyName.value = '';
    editingId.value = null;
  }
});

watch(dialogVisible, (newValue) => {
  emit('update:show', newValue);
});

function authHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${props.apiClient.getToken()}`
  };
}

function formatDate(timestamp?: number): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
}

async function loadPasskeys() {
  loading.value = true;
  try {
    const response = await fetch('/auth/passkey/list', {headers: authHeaders()});
    if (response.ok) {
      passkeys.value = await response.json();
    } else if (response.status === 503) {
      browserSupported.value = false;
    }
  } catch (error) {
    console.error('Failed to load passkeys:', error);
    errorMessage.value = 'Failed to load passkeys';
  } finally {
    loading.value = false;
  }
}

async function enrollPasskey() {
  if (!formValid.value || newPasskeyName.value.trim().length === 0 || isEnrolling.value) return;

  errorMessage.value = '';
  successMessage.value = '';
  isEnrolling.value = true;

  try {
    const name = newPasskeyName.value.trim();
    const optionsResponse = await fetch('/auth/passkey/register/options', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({})
    });
    if (!optionsResponse.ok) {
      const error = await optionsResponse.json().catch(() => ({error: 'Failed to start passkey enrollment'}));
      throw new Error(error.error || 'Failed to start passkey enrollment');
    }
    const optionsJSON = await optionsResponse.json();
    const attestation = await startRegistration({optionsJSON});
    const verifyResponse = await fetch('/auth/passkey/register/verify', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({name, attResp: attestation})
    });
    if (!verifyResponse.ok) {
      const error = await verifyResponse.json().catch(() => ({error: 'Passkey enrollment could not be verified'}));
      throw new Error(error.error || 'Passkey enrollment could not be verified');
    }
    successMessage.value = `Passkey "${name}" was enrolled. You can now use it to sign in.`;
    newPasskeyName.value = '';
    await loadPasskeys();
    emit('changed');
  } catch (error: any) {
    console.error('Passkey enrollment failed:', error);
    errorMessage.value = error?.name === 'NotAllowedError'
        ? 'Passkey enrollment was cancelled.'
        : (error?.message || 'Passkey enrollment failed');
  } finally {
    isEnrolling.value = false;
  }
}

function startRename(passkey: I_PasskeySummary) {
  editingId.value = passkey._id;
  editName.value = passkey.name;
}

function cancelRename() {
  editingId.value = null;
  editName.value = '';
}

async function saveRename(passkey: I_PasskeySummary) {
  if (editName.value.trim().length < 2) return;
  try {
    const response = await fetch(`/auth/passkey/${encodeURIComponent(passkey._id)}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({name: editName.value.trim()})
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({error: 'Failed to rename passkey'}));
      throw new Error(error.error || 'Failed to rename passkey');
    }
    passkey.name = editName.value.trim();
    editingId.value = null;
    emit('changed');
  } catch (error: any) {
    errorMessage.value = error?.message || 'Failed to rename passkey';
  }
}

async function deletePasskey(passkey: I_PasskeySummary) {
  isDeleting.value = true;
  try {
    const response = await fetch(`/auth/passkey/${encodeURIComponent(passkey._id)}`, {
      method: 'DELETE',
      headers: authHeaders()
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({error: 'Failed to delete passkey'}));
      throw new Error(error.error || 'Failed to delete passkey');
    }
    successMessage.value = `Passkey "${passkey.name}" was deleted.`;
    confirmDelete.value = null;
    await loadPasskeys();
    emit('changed');
  } catch (error: any) {
    errorMessage.value = error?.message || 'Failed to delete passkey';
  } finally {
    isDeleting.value = false;
  }
}

function closeDialog() {
  dialogVisible.value = false;
}
</script>
