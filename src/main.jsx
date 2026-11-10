import React from 'react'
import { createRoot } from 'react-dom/client'
import { MotionConfig } from 'framer-motion'
import App from './App.jsx'
import { AuthProvider } from './context/AuthContext.js'
import './index.css'

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <AuthProvider>
      <MotionConfig reducedMotion="user">
        <App />
      </MotionConfig>
    </AuthProvider>
  </React.StrictMode>,
)
