/* ============================================
   PIGGY APP — Auth Service
   Handles authentication and profile management
   ============================================ */

import { getClient, isUsingMockData } from './supabase.js';
import { MOCK_USER, MOCK_PROFILE } from './mockData.js';
import { AppState } from '../state.js';
import { generateMockReferralCode } from './referralService.js';
import { expireWelcomeBonusIfDue, syncAndExpireMarketingBonuses } from './walletService.js';
import { clearAppCache } from './pwaService.js';
import { validateRegistrationEmail } from './emailValidation.js';

// Mock session control
let mockLoggedIn = false;
let mockProfile = { ...MOCK_PROFILE, terms_accepted: false, habeas_data_accepted: false };

/**
 * Helper to compute 1 or 2 initials from full name.
 * e.g. "Hermes Lemos" -> "HL", "Juan" -> "J"
 */
export function getUserInitials(name) {
    if (!name || typeof name !== 'string') return 'P';
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'P';
    if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
    const firstInitial = parts[0].charAt(0).toUpperCase();
    const lastInitial = parts[parts.length - 1].charAt(0).toUpperCase();
    return `${firstInitial}${lastInitial}`;
}

/**
 * Sign in / Sign up with Google OAuth.
 */
export async function signInWithGoogle() {
    if (isUsingMockData()) {
        mockLoggedIn = true;
        mockProfile = {
            ...MOCK_PROFILE,
            full_name: 'Usuario Google',
            email: 'google.user@example.com',
            terms_accepted: true,
            habeas_data_accepted: true,
            consumption_balance: 20000,
            welcome_bonus_status: 'active',
        };
        AppState.set({
            currentUser: { ...MOCK_USER, email: 'google.user@example.com' },
            profile: { ...mockProfile },
            isAuthenticated: true,
        });
        return { error: null };
    }

    const client = getClient();
    const { error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: {
            redirectTo: window.location.origin
        }
    });

    return { error: error?.message || null };
}

/**
 * Helper de resiliencia: Verifica o crea en public.profiles el registro del usuario.
 * Resuelve el problema donde un usuario existe en auth.users (puede hacer login) pero
 * no tiene fila en public.profiles debido a fallos de RLS o triggers en el registro inicial.
 */
async function ensureProfileExists(client, user, fallbackMeta = {}) {
    if (!user) return null;
    try {
        const { data } = await client.from('profiles')
            .select('*')
            .eq('id', user.id)
            .maybeSingle();

        if (data) return data;

        console.warn('🐷 Perfil huérfano detectado en public.profiles. Sincronizando desde auth.users...');
        const newProfile = {
            id: user.id,
            full_name: fallbackMeta.full_name || user.user_metadata?.full_name || user.email,
            email: user.email,
            whatsapp: fallbackMeta.whatsapp || user.user_metadata?.whatsapp || null,
            terms_accepted: true,
            habeas_data_accepted: true,
            welcome_bonus_status: 'active',
        };

        const { data: createdProfile, error: upsertError } = await client
            .from('profiles')
            .upsert(newProfile)
            .select()
            .maybeSingle();

        if (upsertError) {
            console.warn('🐷 Error al autorrecuperar perfil huérfano:', upsertError.message);
            return newProfile;
        }
        return createdProfile || newProfile;
    } catch (e) {
        console.error('🐷 Excepción en ensureProfileExists:', e);
        return null;
    }
}

/**
 * Sign up with email and password.
 * Terms are already accepted before calling this function.
 */
export async function signUp({ email, password, fullName, whatsapp }, onProgress = () => {}) {
    const emailValidation = validateRegistrationEmail(email);
    if (!emailValidation.valid) {
        return { user: null, error: emailValidation.reason };
    }

    const normalizedEmail = emailValidation.normalizedEmail;
    const cleanWhatsapp = (whatsapp && typeof whatsapp === 'string' && whatsapp.trim().length > 0) ? whatsapp.trim() : null;
    if (isUsingMockData()) {
        onProgress('⚙️ Modo demo detectado. Configurando usuario simulado...');
        mockLoggedIn = true;
        mockProfile = {
            ...MOCK_PROFILE,
            full_name: fullName,
            whatsapp: cleanWhatsapp,
            email: normalizedEmail,
            terms_accepted: true,
            habeas_data_accepted: true,
            referral_code: generateMockReferralCode(fullName),
            consumption_balance: 20000,
            welcome_bonus_status: 'active',
        };
        AppState.set({
            currentUser: { ...MOCK_USER, email: normalizedEmail },
            profile: { ...mockProfile },
            isAuthenticated: true,
        });
        return { user: MOCK_USER, error: null };
    }

    onProgress('🔑 Enviando datos al servidor de seguridad Supabase...');
    const client = getClient();
    try {
        const { data, error } = await client.auth.signUp({
            email: normalizedEmail,
            password,
            options: {
                data: {
                    full_name: fullName,
                    whatsapp: cleanWhatsapp
                }
            }
        });

        if (error) {
            console.error('🐷 Supabase signUp direct error:', error);
            const errorMsg = error.message || error.error_description || error.msg || error.description || error.error?.message || (typeof error === 'string' ? error : error);
            return { user: null, error: errorMsg };
        }

        // Detectar si el usuario ya existía previamente (Supabase retorna identities vacío para evitar enumeración)
        if (data.user && !data.session && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
            return { user: null, error: 'User already registered' };
        }

        // Si se requiere confirmación por email y no hay sesión activa aún
        const requiresConfirmation = data.user && !data.session;

        // Create profile with terms already accepted
        if (data.user) {
            onProgress('📝 Creando tu perfil en la base de datos de usuarios...');
            const profile = {
                id: data.user.id,
                full_name: fullName,
                email: normalizedEmail,
                whatsapp: cleanWhatsapp,
                terms_accepted: true,
                habeas_data_accepted: true,
                welcome_bonus_status: 'active',
            };

            const { data: createdProfile, error: profileError } = await client
                .from('profiles')
                .upsert(profile)
                .select()
                .maybeSingle();

            if (profileError) {
                console.warn('🐷 Profile upsert error:', profileError.message);
            }

            const finalProfile = createdProfile || profile;

            onProgress('🎁 Asignando bono de bienvenida y configurando tu sesión...');
            
            if (!requiresConfirmation) {
                // Update AppState immediately with fresh profile
                AppState.set({
                    currentUser: data.user,
                    profile: { ...finalProfile, consumption_balance: finalProfile.consumption_balance ?? 20000 },
                    isAuthenticated: true,
                });
            }
        }

        return { user: data.user, requiresConfirmation, error: null };
    } catch (err) {
        console.error('🐷 Exception in signUp:', err);
        const errorMsg = err?.message || (typeof err === 'string' ? err : 'Error de conexión con el servidor.');
        return { user: null, error: errorMsg };
    }
}

/**
 * Sign in with email and password.
 */
export async function signIn({ email, password }, onProgress = () => {}) {
    if (isUsingMockData()) {
        onProgress('⚙️ Modo demo detectado. Iniciando sesión simulada...');
        mockLoggedIn = true;
        mockProfile = { ...MOCK_PROFILE, terms_accepted: true, habeas_data_accepted: true };
        AppState.set({
            currentUser: { ...MOCK_USER, email },
            profile: { ...mockProfile },
            isAuthenticated: true,
        });
        return { user: MOCK_USER, error: null };
    }

    onProgress('🔑 Verificando tu correo y contraseña con el sistema de seguridad...');
    const client = getClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });

    if (error) return { user: null, error: error.message };

    // Fetch profile and update state
    if (data.user) {
        onProgress('⏳ Credenciales correctas. Consultando datos de tu perfil en la base de datos...');
        // Background maintenance tasks & cache sync — do not block user login
        clearAppCache().catch(e => console.warn('clearAppCache err:', e));
        expireWelcomeBonusIfDue(data.user.id).catch(e => console.warn('expireWelcomeBonus err:', e));
        syncAndExpireMarketingBonuses(data.user.id).catch(e => console.warn('syncBonuses err:', e));
        const profile = await getProfile();
        onProgress('✅ Perfil verificado. Preparando tu granja agro...');
        AppState.set({
            currentUser: data.user,
            profile,
            isAuthenticated: true,
            showLegalModal: profile && !profile.terms_accepted,
        });
    }

    return { user: data.user, error: null };
}

/**
 * Sign out.
 */
export async function signOut() {
    if (isUsingMockData()) {
        mockLoggedIn = false;
        AppState.reset();
        return;
    }

    const client = getClient();
    await client.auth.signOut();
    AppState.reset();
}

/**
 * Fetch user profile.
 */
export async function getProfile() {
    if (isUsingMockData()) {
        return mockLoggedIn ? { ...mockProfile } : null;
    }

    const client = getClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) return null;

    return await ensureProfileExists(client, user);
}

/**
 * Accept terms and habeas data (for existing users who haven't accepted).
 */
export async function acceptTerms() {
    if (isUsingMockData()) {
        mockProfile.terms_accepted = true;
        mockProfile.habeas_data_accepted = true;
        AppState.set({
            profile: { ...mockProfile },
            showLegalModal: false,
        });
        return { error: null };
    }

    const client = getClient();
    const { data: { user } } = await client.auth.getUser();

    const { error } = await client.from('profiles')
        .update({ terms_accepted: true, habeas_data_accepted: true })
        .eq('id', user.id);

    if (!error) {
        const profile = await getProfile();
        AppState.set({ profile, showLegalModal: false });
    }

    return { error: error?.message || null };
}

export const acceptLegalTerms = acceptTerms;

export function hasAcceptedTerms() {
    const profile = AppState.get('profile') || mockProfile;
    return !!(profile?.terms_accepted && profile?.habeas_data_accepted);
}

/**
 * Check current session on app load.
 */
export async function checkSession() {
    if (isUsingMockData()) {
        const storedBal = parseFloat(localStorage.getItem('mock_wallet_balance') || '2000000');
        AppState.set({
            currentUser: { ...MOCK_USER },
            profile: { ...MOCK_PROFILE, wallet_balance: storedBal },
            isAuthenticated: true,
            authLoading: false,
        });
        return;
    }

    const client = getClient();
    const { data: { session } } = await client.auth.getSession();

    if (session?.user) {
        // Background maintenance tasks & cache sync — do not block session restoration
        clearAppCache().catch(e => console.warn('clearAppCache err:', e));
        expireWelcomeBonusIfDue(session.user.id).catch(e => console.warn('expireWelcomeBonus err:', e));
        syncAndExpireMarketingBonuses(session.user.id).catch(e => console.warn('syncBonuses err:', e));
        const profile = await getProfile();
        const isGoogleUser = session.user.app_metadata?.provider === 'google';
        const needsWhatsApp = isGoogleUser && !profile?.whatsapp;

        AppState.set({
            currentUser: session.user,
            profile,
            isAuthenticated: true,
            authLoading: false,
            showLegalModal: profile && !profile.terms_accepted,
            showWhatsAppModal: needsWhatsApp,
        });
    } else {
        AppState.set({ authLoading: false });
    }

    // Escuchar cambios de estado (recuperación de contraseña y login via OAuth redirect)
    client.auth.onAuthStateChange(async (event, session) => {
        if (event === 'PASSWORD_RECOVERY') {
            console.log('🐷 PASSWORD_RECOVERY event caught!');
            AppState.set({ isResettingPassword: true });
        }

        // Detectar cuando el usuario regresa del redirect de Google OAuth
        if (event === 'SIGNED_IN' && session?.user) {
            clearAppCache().catch(e => console.warn('clearAppCache err:', e));
            const isGoogleUser = session.user.app_metadata?.provider === 'google';
            if (isGoogleUser) {
                const profile = await getProfile();
                const needsWhatsApp = !profile?.whatsapp;
                AppState.set({
                    currentUser: session.user,
                    profile,
                    isAuthenticated: true,
                    showWhatsAppModal: needsWhatsApp,
                });
            }
        }
    });
}

/**
 * Send password reset email.
 */
export async function sendPasswordReset(email) {
    if (isUsingMockData()) {
        console.log(`🐷 Mock: Sending password reset to ${email}`);
        return { error: null };
    }

    const client = getClient();
    const { error } = await client.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/#auth`
    });

    return { error: error?.message || null };
}

/**
 * Update password for current authenticated user (recovery flow).
 */
export async function updateUserPassword(newPassword) {
    if (isUsingMockData()) {
        AppState.set({ isResettingPassword: false });
        return { error: null };
    }

    const client = getClient();
    const { error } = await client.auth.updateUser({ password: newPassword });
    if (!error) {
        AppState.set({ isResettingPassword: false });
    }
    return { error: error?.message || null };
}

export { updateUserPassword as updatePassword };

/**
 * Update user profile in Supabase and AppState.
 * Updates personal and banking information.
 */
export async function updateUserProfile(updates) {
    if (isUsingMockData()) {
        const currentProfile = AppState.get('profile') || {};
        mockProfile = { ...currentProfile, ...updates };
        AppState.set({ profile: { ...mockProfile } });
        return { data: mockProfile, error: null };
    }

    const client = getClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) return { data: null, error: 'No hay usuario autenticado.' };

    const currentProfile = AppState.get('profile') || {};

    const payload = {
        id: user.id,
        email: user.email,
        ...updates
    };

    const { data, error } = await client
        .from('profiles')
        .upsert(payload, { onConflict: 'id' })
        .select()
        .maybeSingle();

    if (!error) {
        const newProfile = { ...currentProfile, ...(data || payload) };
        AppState.set({ profile: newProfile });
        return { data: newProfile, error: null };
    }

    console.error('Error updating profile in Supabase:', error.message);
    return { data: null, error: error.message };
}