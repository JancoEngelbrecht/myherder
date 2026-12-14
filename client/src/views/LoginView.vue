<template>
  <div class="login-page">
    <div class="login-hero">
      <router-link to="/login/super" class="sa-link">
        {{ t('login.superAdminLink') }}
      </router-link>
      <div class="login-logo">
        <img
          src="/icons/icon-192.png"
          alt="MyHerder"
          width="80"
          height="80"
          class="login-logo-img"
        />
      </div>
      <h1 class="login-title">{{ t('login.title') }}</h1>
      <p v-if="farmName" class="login-farm-name">{{ farmName }}</p>
      <p class="login-subtitle">{{ t('login.subtitle') }}</p>
    </div>

    <div class="login-card">
      <!-- Farm code field -->
      <div class="form-group farm-code-group">
        <label class="form-label">{{ t('login.farmCode') }}</label>
        <input
          v-model="farmCode"
          type="text"
          class="form-input farm-code-input"
          :placeholder="t('login.farmCodePlaceholder')"
          autocomplete="off"
          maxlength="20"
          @input="farmCode = farmCode.toUpperCase()"
        />
      </div>

      <!-- Tab switcher -->
      <div class="login-tabs">
        <button
          class="login-tab"
          :class="{ active: activeTab === 'admin' }"
          @click="activeTab = 'admin'"
        >
          {{ t('login.tabAdmin') }}
        </button>
        <button
          v-if="farmCode"
          class="login-tab"
          :class="{ active: activeTab === 'worker' }"
          @click="activeTab = 'worker'"
        >
          {{ t('login.tabWorker') }}
        </button>
      </div>

      <!-- Error banner -->
      <Transition name="fade">
        <div v-if="errorMsg" class="error-box">
          {{ errorMsg }}
        </div>
      </Transition>

      <!-- Admin tab -->
      <form v-if="activeTab === 'admin'" class="login-form" @submit.prevent="handleAdminLogin">
        <div class="form-group">
          <label class="form-label">{{ t('login.username') }}</label>
          <input
            v-model="adminForm.username"
            type="text"
            class="form-input"
            :placeholder="t('login.usernamePlaceholder')"
            autocomplete="username"
            required
          />
        </div>

        <div class="form-group">
          <label class="form-label">{{ t('login.password') }}</label>
          <input
            v-model="adminForm.password"
            type="password"
            class="form-input"
            :placeholder="t('login.passwordPlaceholder')"
            autocomplete="current-password"
            required
          />
        </div>

        <button type="submit" class="btn-primary" :disabled="loading">
          <span
            v-if="loading"
            class="spinner"
            style="width: 18px; height: 18px; border-width: 2px"
          />
          <span v-else>{{ t('login.loginBtn') }}</span>
        </button>
      </form>

      <!-- Worker tab (PIN) -->
      <form v-else class="login-form" @submit.prevent="handlePinLogin">
        <div class="form-group">
          <label class="form-label">{{ t('login.username') }}</label>
          <input
            v-model="workerForm.username"
            type="text"
            class="form-input"
            :placeholder="t('login.usernamePlaceholder')"
            autocomplete="username"
            required
          />
        </div>

        <!-- PIN Keypad -->
        <div class="form-group">
          <label class="form-label">{{ t('login.pin') }}</label>
          <div class="pin-display">
            <span
              v-for="i in 4"
              :key="i"
              class="pin-dot"
              :class="{ filled: workerForm.pin.length >= i }"
            />
          </div>
        </div>

        <div class="pin-keypad">
          <button
            v-for="key in keypadKeys"
            :key="key"
            type="button"
            class="pin-key"
            :class="{ wide: key === '0' }"
            @click="handlePinKey(key)"
          >
            {{ key === 'del' ? '⌫' : key }}
          </button>
        </div>

        <button type="submit" class="btn-primary" :disabled="loading || workerForm.pin.length < 4">
          <span
            v-if="loading"
            class="spinner"
            style="width: 18px; height: 18px; border-width: 2px"
          />
          <span v-else>{{ t('login.loginBtn') }}</span>
        </button>
      </form>

      <!-- Remember me (shared by both tabs) -->
      <div class="remember-row">
        <label class="remember-label">
          <input v-model="rememberMe" type="checkbox" class="remember-checkbox" />
          {{ t('login.rememberMe') }}
        </label>
      </div>

      <!-- Language toggle -->
      <div class="lang-row">
        <button class="lang-btn" :class="{ active: locale === 'en' }" @click="setLocale('en')">
          EN
        </button>
        <span class="lang-divider">|</span>
        <button class="lang-btn" :class="{ active: locale === 'af' }" @click="setLocale('af')">
          AF
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'

const { t, locale } = useI18n()
const router = useRouter()
const authStore = useAuthStore()

const activeTab = ref('admin')
const farmName = ref('')
const farmCode = ref(localStorage.getItem('farm_code') || '')

// If no farm code, force admin tab (super-admin mode)
watch(farmCode, (val) => {
  if (!val && activeTab.value === 'worker') {
    activeTab.value = 'admin'
  }
})

onMounted(async () => {
  try {
    const { data } = await import('../services/api.js').then((m) => m.default.get('/settings'))
    farmName.value = data.farm_name || ''
  } catch {
    // Silently ignore — farm name on login is optional
  }
})
const loading = ref(false)
const rememberMe = ref(false)
const errorMsg = ref('')

const adminForm = reactive({ username: '', password: '' })
const workerForm = reactive({ username: '', pin: '' })

const keypadKeys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0']

function handlePinKey(key) {
  if (key === 'del') {
    workerForm.pin = workerForm.pin.slice(0, -1)
  } else if (workerForm.pin.length < 4) {
    workerForm.pin += key
  }
}

function setLocale(lang) {
  locale.value = lang
  localStorage.setItem('locale', lang)
}

function getErrorMessage(err) {
  if (err.message === 'offline-no-session') return t('sync.cannotLogin')
  const status = err.response?.status
  if (status === 423) return t('login.errorLocked')
  if (status === 429) return t('login.errorRateLimited')
  if (status === 401 || status === 400) {
    const serverMsg = err.response?.data?.error
    if (serverMsg === 'Invalid farm code') return t('login.invalidFarmCode')
    return t('login.errorInvalid')
  }
  return t('login.errorNetwork')
}

async function handleLogin(loginFn, onError?) {
  errorMsg.value = ''
  loading.value = true
  try {
    const data = await loginFn()

    // 2FA redirects
    if (data.requires_totp_setup) {
      router.push('/auth/setup-2fa')
      return
    }
    if (data.requires_2fa) {
      router.push('/auth/2fa')
      return
    }

    router.push('/')
  } catch (err) {
    errorMsg.value = getErrorMessage(err)
    onError?.()
  } finally {
    loading.value = false
  }
}

function handleAdminLogin() {
  handleLogin(() =>
    authStore.login(
      adminForm.username,
      adminForm.password,
      farmCode.value || undefined,
      rememberMe.value
    )
  )
}

function handlePinLogin() {
  handleLogin(
    () => authStore.loginPin(workerForm.username, workerForm.pin, farmCode.value, rememberMe.value),
    () => {
      workerForm.pin = ''
    }
  )
}
</script>

<style scoped>
/* 3.12 — refined gradient stops */
.login-page {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: linear-gradient(
    165deg,
    var(--primary-dark) 0%,
    var(--primary) 40%,
    #059669 70%,
    var(--primary-light) 100%
  );
}

/* 3.12 — hero section with subtle text shadow */
.login-hero {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px 28px;
  text-align: center;
  position: relative;
}

.sa-link {
  position: absolute;
  top: 16px;
  right: 16px;
  font-size: 0.75rem;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.5);
  text-decoration: none;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  border: 1px solid rgba(255, 255, 255, 0.2);
  transition:
    color 0.15s,
    border-color 0.15s;
}

.sa-link:hover {
  color: rgba(255, 255, 255, 0.85);
  border-color: rgba(255, 255, 255, 0.5);
}

.login-logo {
  margin-bottom: 14px;
}

.login-logo-img {
  border-radius: 16px;
  filter: drop-shadow(0 4px 12px rgba(0, 0, 0, 0.2));
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.2);
  font-family: var(--font-body);
}

.login-title {
  font-size: 2.125rem;
  font-weight: 700;
  color: #fff;
  letter-spacing: -0.025em;
  text-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
}

.login-farm-name {
  font-size: 1rem;
  color: rgba(255, 255, 255, 0.92);
  font-weight: 500;
  margin-top: 6px;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.15);
}

.login-subtitle {
  font-size: 0.9375rem;
  color: rgba(255, 255, 255, 0.72);
  margin-top: 4px;
}

.login-card {
  background: var(--bg);
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  padding: 24px 20px 32px;
  box-shadow: 0 -8px 40px rgba(0, 0, 0, 0.15);
}

.farm-code-group {
  margin-bottom: 16px;
}

.farm-code-input {
  text-transform: uppercase;
  font-family: var(--font-mono);
  letter-spacing: 0.1em;
  font-weight: 600;
}

/* 3.11 — tab switcher with smoother active transition */
.login-tabs {
  display: flex;
  background: var(--surface-2);
  border-radius: var(--radius);
  padding: 4px;
  margin-bottom: 20px;
  border: 1px solid var(--border);
}

.login-tab {
  flex: 1;
  padding: 10px;
  border-radius: var(--radius-sm);
  border: none;
  background: transparent;
  font-weight: 600;
  font-size: 0.875rem;
  color: var(--text-muted);
  cursor: pointer;
  transition:
    background 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease;
}

.login-tab.active {
  background: var(--surface);
  color: var(--primary);
  box-shadow: var(--shadow-sm);
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* PIN display */
.pin-display {
  display: flex;
  justify-content: center;
  gap: 16px;
  padding: 12px 0;
}

.pin-dot {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--border-strong);
  background: transparent;
  transition:
    background 0.2s ease,
    border-color 0.2s ease,
    transform 0.15s ease;
}

.pin-dot.filled {
  background: var(--primary);
  border-color: var(--primary);
  transform: scale(1.15);
}

/* 3.10 — PIN keypad with rounder keys + better press feedback */
.pin-keypad {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin-top: 4px;
}

.pin-key {
  padding: 15px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 1.25rem;
  font-weight: 600;
  color: var(--text);
  cursor: pointer;
  transition:
    background 0.12s ease,
    transform 0.12s ease,
    box-shadow 0.12s ease;
  font-family: var(--font-mono);
  box-shadow: var(--shadow-card);
}

@media (hover: hover) {
  .pin-key:hover {
    background: var(--surface-2);
  }
}

.pin-key:active {
  background: var(--primary-bg);
  border-color: rgba(4, 120, 87, 0.25);
  transform: scale(0.92);
  box-shadow: none;
}

/* Remember me */
.remember-row {
  display: flex;
  justify-content: center;
  margin-top: 8px;
}

.remember-label {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 0 8px;
  font-family: var(--font-body);
  font-size: 0.875rem;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.remember-checkbox {
  width: 20px;
  height: 20px;
  accent-color: var(--primary);
  cursor: pointer;
}

/* Language row */
.lang-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 20px;
}

.lang-btn {
  padding: 4px 12px;
  border-radius: var(--radius-full);
  border: 1.5px solid var(--border);
  background: transparent;
  font-size: 0.8125rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    border-color 0.15s;
}

.lang-btn.active {
  background: var(--primary);
  color: #fff;
  border-color: var(--primary);
}

.lang-divider {
  color: var(--border-strong);
}
</style>
