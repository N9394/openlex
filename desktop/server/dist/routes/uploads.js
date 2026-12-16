"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const path_1 = __importDefault(require("path"));
const auth_1 = require("../middleware/auth");
const client_1 = require("@prisma/client");

let prisma = new client_1.PrismaClient();
const router = express_1.default.Router();

function safeFilename(raw) {
    const filename = String(raw || '');
    if (!filename) return null;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;
    if (path_1.default.basename(filename) !== filename) return null;
    return filename;
}

router.get('/:filename', auth_1.authenticateToken, async (req, res) => {
    const filename = safeFilename(req.params.filename);
    if (!filename) {
        return res.status(400).json({ error: 'Invalid filename' });
    }
    const uploadsDir = path_1.default.resolve(__dirname, '../../uploads');
    const resolved = path_1.default.resolve(uploadsDir, filename);
    if (!resolved.startsWith(uploadsDir + path_1.default.sep)) {
        return res.status(400).json({ error: 'Invalid filename' });
    }
    const userId = req.user && (req.user.userId || req.user.id);
    if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const doc = await prisma.document.findFirst({
        where: { userId, filepath: { endsWith: filename } },
        select: { id: true },
    });
    if (!doc) {
        return res.status(404).json({ error: 'Not found' });
    }
    return res.sendFile(resolved);
});

exports.default = router;
exports._safeFilename = safeFilename;
exports._setPrisma = (p) => { prisma = p; };
