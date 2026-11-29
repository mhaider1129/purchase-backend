'use strict';
const mockGet=jest.fn(),mockUpdate=jest.fn();
jest.mock('../services/permissionAdministrationService',()=>({createService:()=>({get:mockGet,update:mockUpdate})}));
jest.mock('../config/db',()=>({query:jest.fn()}));
const {getUserPermissions,updateUserPermissions}=require('../controllers/permissionsController');
beforeEach(()=>jest.clearAllMocks());
test('GET uses authenticated identity and exposes provenance without replacing effective compatibility field',async()=>{
 const view={contract_version:2,permissions:['x'],direct_permissions:[],inherited_permissions:['x'],version:'review'};mockGet.mockResolvedValue(view);const res={json:jest.fn()},next=jest.fn();await getUserPermissions({user:{id:7},params:{userId:'12'}},res,next);expect(mockGet).toHaveBeenCalledWith(7,'12');expect(res.json).toHaveBeenCalledWith(view);expect(next).not.toHaveBeenCalled();
});
test('PUT cannot replace authenticated actor through body fields',async()=>{
 const error=Object.assign(new Error('Old or ambiguous permission contract'),{statusCode:400});mockUpdate.mockRejectedValue(error);const body={permissions:['x'],actorId:99},next=jest.fn(),res={json:jest.fn()};await updateUserPermissions({user:{id:7},params:{userId:'12'},body},res,next);expect(mockUpdate).toHaveBeenCalledWith(7,'12',body);expect(next).toHaveBeenCalledWith(error);expect(res.json).not.toHaveBeenCalled();
});
test('authorization and stale-review service failures remain client-visible errors',async()=>{
 for(const statusCode of [403,404,409]){const error=Object.assign(new Error('Access denied or changed'),{statusCode});mockGet.mockRejectedValue(error);const next=jest.fn();await getUserPermissions({user:{id:7},params:{userId:'12'}},{json:jest.fn()},next);expect(next).toHaveBeenCalledWith(error);}
});
