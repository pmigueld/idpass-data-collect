/*
 * Licensed to the Association pour la cooperation numerique (ACN) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ACN licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { extractParentUUIDInPath } from '@/utils/formIoUtils'
import {
  createRouter,
  createWebHistory,
  isNavigationFailure,
  NavigationFailureType,
  type RouteLocationNormalized,
  type RouteLocationRaw
} from 'vue-router'
import HomeView from '@/views/HomeView.vue'
import { hasStore, selectStore } from '@/store'
import { useAuthManagerStore } from '@/store/authManager'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'home', component: HomeView, meta: { title: 'ID PASS DataCollect' } },
    {
      path: '/tools',
      name: 'tools',
      component: () => import('@/views/ToolsView.vue'),
      meta: { title: 'Tools' }
    },
    {
      path: '/tools/claim169',
      name: 'claim169-hub',
      component: () => import('@/views/Claim169HubView.vue'),
      meta: { title: 'Claim-169 Verification', transition: 'slide-x-reverse' }
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/SettingsView.vue'),
      meta: { title: 'Settings' }
    },
    {
      path: '/login/:id',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { title: 'Sign In' }
    },
    {
      path: '/app/:id',
      name: 'app',
      component: () => import('@/views/AppView.vue'),
      meta: { requiresAuth: true, title: 'Collection Program', transition: 'slide-x-reverse' }
    },
    {
      path: '/app/:id/:rest(.+/)?:entity',
      name: 'entity',
      component: () => import('@/views/EntityView.vue'),
      props: (route) => {
        const id = route.params.id
        const rest = route.params.rest
        const entity = route.params.entity

        // get last route param
        let parentGuid = ''
        if (typeof rest === 'string') {
          // Remove trailing slash and split
          const parts = rest.replace(/\/$/, '').split('/')
          parentGuid = parts[parts.length - 2] || ''
        }

        return { id, parentGuid, entity }
      },
      meta: { requiresAuth: true, title: 'Records', transition: 'slide-x-reverse' }
    },
    {
      path: '/app/:id/:rest(.+/)?:entity/new',
      name: 'entity-new',
      component: () => import('@/views/NewView.vue'),
      props: (route) => {
        const id = route.params.id
        const entity = route.params.entity

        const parentGuid = extractParentUUIDInPath(route.fullPath)

        return { id, parentGuid, entity }
      },
      meta: { requiresAuth: true, title: 'New Entry', transition: 'slide-x-reverse' }
    },
    {
      path: '/app/:id/:rest(.+/)?:entity/:guid/detail',
      name: 'entity-detail',
      component: () => import('@/views/DetailView.vue'),
      meta: { requiresAuth: true, title: 'Record Detail', transition: 'slide-x-reverse' }
    },
    {
      path: '/app/:id/:rest(.+/)?:entity/:guid/edit',
      name: 'entity-edit',
      component: () => import('@/views/EditView.vue'),
      meta: { requiresAuth: true, title: 'Edit Entry', transition: 'slide-x-reverse' }
    },
    {
      path: '/app/:id/login',
      name: 'app-login',
      component: () => import('@/views/auth/AuthScreen.vue'),
      meta: { title: 'Sign In' }
    },
    {
      path: '/app/:id/oidc-login',
      name: 'oidc-login',
      component: () => import('@/views/auth/AuthScreen.vue'),
      meta: { title: 'Sign In' }
    },
    {
      path: '/callback',
      name: 'callback',
      component: () => import('@/views/auth/AuthScreen.vue'),
      meta: { title: 'Signing In' }
    },
    {
      path: '/scan-claim169',
      name: 'scan-claim169',
      component: () => import('@/components/Claim169Scanner.vue'),
      meta: { requiresAuth: false, title: 'Scan Credential' }
    },
    {
      path: '/claim169-identity',
      name: 'claim169-identity',
      component: () => import('@/views/Claim169IdentityView.vue'),
      meta: { requiresAuth: false, title: 'Verified Identity' }
    }
  ]
})

/**
 * Router guard using AuthManager for authentication
 *
 * For routes requiring auth:
 * 1. Use AuthManager to check authentication status
 * 2. If not authenticated, redirect to app-specific login
 * 3. Initialize authManager with proper configuration
 */
const guardProgramRoute = async (
  to: RouteLocationNormalized,
  appId: string
): Promise<true | RouteLocationRaw> => {
  const authManagerStore = useAuthManagerStore()
  const login = { name: 'app-login', params: { id: appId } }
  const isLoginRoute =
    to.name === 'app-login' || to.name === 'oidc-login' || to.name === 'login'

  // Initialize for login routes, when the app ID changes, or when the program
  // has no store yet
  if (isLoginRoute || authManagerStore.appId !== appId || !hasStore(appId)) {
    try {
      await authManagerStore.initialize(appId)
    } catch (error) {
      console.error('Failed to initialize auth manager:', error)
      // Login routes continue even if initialization fails
      return isLoginRoute ? true : login
    }
  }

  if (!to.meta.requiresAuth) return true

  try {
    // Also initializes authManager when it is not ready for this app
    const status = await authManagerStore.checkAuthenticationStatus(appId)
    // Never confirm a program route whose store cannot be selected
    return status.isAuthenticated && hasStore(appId) ? true : login
  } catch (error) {
    console.error('Authentication check failed:', error)
    return login
  }
}

// Program navigations are checked one at a time, because they share one auth
// manager. Routes without a program do not wait for them.
let lastProgramCheck: Promise<unknown> = Promise.resolve()

// The router follows a guard's redirect even when a newer navigation has
// replaced the one it belongs to. An outdated check therefore returns `true`,
// which lets the router cancel it.
let latestNavigation: RouteLocationNormalized | undefined

router.beforeEach((to) => {
  latestNavigation = to
  const appId = to.params.id
  if (typeof appId !== 'string' || !appId) {
    if (!to.meta.requiresAuth) return true
    console.error('No app ID found in route')
    return { name: 'home' }
  }
  const check = lastProgramCheck.then(async () => {
    if (latestNavigation !== to) return true
    const result = await guardProgramRoute(to, appId)
    return latestNavigation === to ? result : true
  })
  lastProgramCheck = check.catch(() => undefined)
  return check
})

// The active store follows the confirmed route, whether or not the program was
// already open before.
router.afterEach((to, _from, failure) => {
  // Choosing the current page again also replaces a pending navigation, but the
  // guard does not run for it
  if (isNavigationFailure(failure, NavigationFailureType.duplicated)) latestNavigation = to
  const appId = to.params.id
  if (!failure && typeof appId === 'string') selectStore(appId)
})

export default router
