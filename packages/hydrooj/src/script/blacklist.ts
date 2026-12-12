/* eslint-disable ts/no-use-before-define */
import Schema from 'schemastery';
import blacklist from '../model/blacklist';
import UserModel from '../model/user';
import db from '../service/db';

async function _address(
    ip: string,
    bset: Set<string>, uset: Set<number>,
    dryrun: boolean, report: Function,
) {
    if (bset.has(ip)) return;
    bset.add(ip);
    report({ message: `ip ${ip}` });
    const users = await db.collection('user').find({ ip }).toArray();
    const tasks = [];
    for (const udoc of users) {
        tasks.push(_user(udoc._id, bset, uset, dryrun, report));
    }
    await Promise.all(tasks);
    if (!dryrun) await blacklist.add(ip);
}

async function _user(
    uid: number,
    bset: Set<string>, uset: Set<number>,
    dryrun: boolean, report: Function,
) {
    if (uset.has(uid)) return;
    uset.add(uid);
    const udoc = await UserModel.getById('system', uid);
    if (!udoc) return;
    report({ message: `user ${udoc._id} ${udoc.uname}` });
    await _address(udoc._loginip, bset, uset, dryrun, report);
    if (!dryrun) await UserModel.ban(uid);
}

export const apply = (ctx) => ctx.addScript(
    'blacklist', 'Add blacklist by ip, uid',
    Schema.object({
        address: Schema.string(),
        user: Schema.number(),
        dryrun: Schema.boolean(),
    }),
    async ({
        address = null, user = null, dryrun = true,
    }, report) => {
        if (address) await _address(address, new Set(), new Set(), dryrun, report);
        if (user) await _user(user, new Set(), new Set(), dryrun, report);
        return true;
    },
);
