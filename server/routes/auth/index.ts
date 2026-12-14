// @ts-nocheck
const express = require('express')

const router = express.Router()

router.use('/', require('./session'))
router.use('/', require('./twoFactor'))
router.use('/', require('./farms'))

module.exports = router
